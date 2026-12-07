// End-to-end secret redaction in a scanning run (SPEC §11.1, PHASES global acceptance): a Standard
// run over a temporary copy of fixtures/scanner-app with the real SAST walk, the real dependency
// audit gate (no consent) and the real verifier talking to a recorded-format local model that is
// asked to verify findings. None of the seeded secret values, nor any 8-character fragment of
// them, may appear in the emitted events (the NDJSON stream), `run_events`, finding rows,
// `ai_runs`, any file under the data directory, or any request body the provider received.
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrawledPage } from '../../src/browser/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import { aiRuns, findings, runEvents } from '../../src/db/schema.js';
import { RunOrchestrator, type RunStages } from '../../src/orchestrator/index.js';
import { createScannerStage } from '../../src/orchestrator/stages.js';
import { SessionAuditConsents } from '../../src/scanner/audit/consent.js';
import type { SecurityHeaderSnapshot } from '../../src/scanner/types.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import {
  startMockServer,
  type MockServer,
  type RecordedRequest,
} from '../ai/providers/mock-server.js';
import { collect, fakeBrowser, fakePage, fakeStages, makeDataDir, memoryDb } from './fakes.js';
import {
  batchFrames,
  doneFrame,
  localOllama,
  MODEL,
  ndjsonDone,
  routeOllama,
  SPECS,
  streamOf,
  testLlmStage,
} from './llm-fakes.js';

const FIXTURE = fileURLToPath(new URL('../../../../fixtures/scanner-app', import.meta.url));
const ORIGIN = 'http://localhost:3300';

/** The secret values seeded in fixtures/scanner-app/src/vulnerable. */
const FIXTURE_SECRETS = [
  'sk-fake-fixture-A7b9C2d4E6f8',
  'Q7v!m2Z@9wT#4xR$8jN',
  'fixture-only.invalid-key-material',
] as const;
/**
 * Added to the copies of files whose findings are verified with source context, so the ±30 lines
 * sent to the model contain a secret that must arrive redacted.
 */
const CONTEXT_SECRET = 'Wq4!Zr8@Kd2#Lx6$Pv9%';
const SECRETS = [...FIXTURE_SECRETS, CONTEXT_SECRET];

/** Every 8-character window of each secret; plain lowercase words (`material`) are not secret. */
const FRAGMENTS: readonly string[] = [
  ...new Set(
    SECRETS.flatMap((secret) =>
      Array.from({ length: secret.length - 7 }, (_, index) => secret.slice(index, index + 8)),
    ).filter((fragment) => !/^[a-z]+$/.test(fragment)),
  ),
];

function leaked(text: string): string[] {
  return FRAGMENTS.filter((fragment) => text.includes(fragment));
}

const NO_HEADERS: SecurityHeaderSnapshot = {
  contentSecurityPolicy: null,
  frameAncestors: false,
  xFrameOptions: null,
  xContentTypeOptions: null,
  strictTransportSecurity: null,
  referrerPolicy: null,
  accessControlAllowOrigin: null,
  accessControlAllowCredentials: null,
};

const SITE: readonly CrawledPage[] = [
  fakePage(`${ORIGIN}/`, { documentHeaders: NO_HEADERS }),
  fakePage(`${ORIGIN}/about`, { index: 1, depth: 1, documentHeaders: NO_HEADERS }),
];

const VERIFIER_SYSTEM = 'Decide whether one static-analysis finding';

function systemPrompt(request: RecordedRequest): string {
  const body = JSON.parse(request.body) as { messages?: { role: string; content: string }[] };
  return body.messages?.find((message) => message.role === 'system')?.content ?? '';
}

function isVerify(request: RecordedRequest): boolean {
  return systemPrompt(request).includes(VERIFIER_SYSTEM);
}

const VERDICT = JSON.stringify({
  verdict: 'vulnerable',
  confidence: 0.9,
  rationale: 'The dynamic value reaches the sink.',
  lines: [2],
});

/** `routeOllama` treats unknown system prompts as generate calls: verification is answered here. */
function generateOrVerify(request: RecordedRequest, res: ServerResponse): void | Promise<void> {
  if (isVerify(request)) return ndjsonDone(VERDICT)(request, res);
  return streamOf([...batchFrames(SPECS), doneFrame()])(request, res);
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

let db: DatabaseService;
let project: string;
let data: ReturnType<typeof makeDataDir>;
let server: MockServer;

beforeEach(async () => {
  db = memoryDb();
  project = mkdtempSync(join(tmpdir(), 'verdict-scan-copy-'));
  cpSync(FIXTURE, project, { recursive: true });
  for (const file of ['evaluate.js', 'process.cjs']) {
    appendFileSync(
      join(project, 'src', 'vulnerable', file),
      `\nexport const apiToken = '${CONTEXT_SECRET}';\n`,
    );
  }
  data = makeDataDir();
  server = await startMockServer();
  await new WorkspaceTrustStore(db).grant(project);
});

afterEach(async () => {
  db.close();
  rmSync(project, { recursive: true, force: true });
  data.cleanup();
  await server.close();
});

describe('scanning run: seeded secrets never leave unredacted', () => {
  it('keeps every seeded secret out of events, rows, ai_runs, files and provider requests', async () => {
    routeOllama(server, {
      generate: Array.from({ length: 40 }, () => generateOrVerify),
    });
    const planner = localOllama(server.origin);
    const llm = testLlmStage({
      profiles: [planner],
      roles: { planner: { profileId: planner.id, model: MODEL }, analyzer: null },
    });
    const { stage: browser } = fakeBrowser({ pages: SITE });
    const stages: RunStages = {
      ...fakeStages(browser).stages,
      llm,
      scanner: createScannerStage({
        auditConsents: new SessionAuditConsents([]),
        homeDir: join(data.dir, 'home'),
        env: {},
      }),
    };
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages, workers: 1 });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project }, mode: 'standard' },
      listener,
    );
    const summary = await handle.done;

    // The run really scanned the copy and really asked the model.
    expect(summary.status).toBe('completed');
    expect(summary.scanner).toMatchObject({
      status: 'completed',
      sast: { status: 'completed' },
      audit: { status: 'not_run', reason: 'no_consent' },
    });
    const rows = db.db.select().from(findings).where(eq(findings.runId, summary.runId)).all();
    expect(rows.map((row) => row.ruleId)).toEqual(
      expect.arrayContaining([
        'secrets.private-key',
        'secrets.provider-token',
        'secrets.high-entropy-literal',
        'code.eval-non-literal',
        'sql.string-concat',
        'exec.child-process-non-literal',
        'xss.dangerously-set-inner-html',
        'cors.wildcard-with-credentials',
      ]),
    );
    const verifyRequests = server.requests.filter(
      (request) => request.method === 'POST' && isVerify(request),
    );
    expect(verifyRequests.length).toBeGreaterThan(0);
    expect(summary.llm?.calls?.['verify_finding']).toBe(verifyRequests.length);
    expect(rows.some((row) => row.verification === 'llm_confirmed')).toBe(true);
    // Source context around a verified finding carried the added secret, redacted.
    const withContext = verifyRequests.filter(
      (request) => request.body.includes('eval(source)') || request.body.includes('process.cjs'),
    );
    expect(withContext.length).toBeGreaterThan(0);
    expect(withContext.some((request) => request.body.includes('[REDACTED'))).toBe(true);

    const stored = db.db
      .select({ payload: runEvents.payloadJson })
      .from(runEvents)
      .where(eq(runEvents.runId, summary.runId))
      .all();
    const recorded = db.db.select().from(aiRuns).where(eq(aiRuns.runId, summary.runId)).all();
    expect(recorded.some((row) => row.purpose === 'verify_finding')).toBe(true);
    const files = filesUnder(data.dir);

    const surfaces: Record<string, string> = {
      events: events.map((event) => JSON.stringify(event)).join('\n'),
      summary: JSON.stringify(summary),
      run_events: JSON.stringify(stored),
      findings: JSON.stringify(rows),
      ai_runs: JSON.stringify(recorded),
      provider_requests: JSON.stringify(
        server.requests.map((request) => ({ url: request.url, body: request.body })),
      ),
      ...Object.fromEntries(
        files.map((file) => [`file:${file}`, readFileSync(file).toString('latin1')]),
      ),
    };
    for (const [surface, text] of Object.entries(surfaces)) {
      expect(leaked(text), surface).toEqual([]);
    }
  }, 60_000);
});
