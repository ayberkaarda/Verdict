// LLM verification in SCANNING (SPEC §3.2, §7): low-confidence candidates go to the model one
// call each, debited as `verify_finding` and recorded in `ai_runs`, using only the calls the run
// has left (none is reserved for verification); the rest stay `unverified`. The verifier itself
// is replaced by a fake that debits the run's counter through the call context the run hands it.
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmCallContext } from '../../src/ai/planner.js';
import type { DatabaseService } from '../../src/db/database.js';
import { aiRuns, findings } from '../../src/db/schema.js';
import { BUDGETS, RunOrchestrator } from '../../src/orchestrator/index.js';
import type {
  PlainScanCandidate,
  ScannerStage,
  VerifyFindingInput,
  VerifyOutcome,
} from '../../src/scanner/types.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { startMockServer, type MockServer } from '../ai/providers/mock-server.js';
import {
  collect,
  fakeBrowser,
  fakePage,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
} from './fakes.js';
import { localOllama, MODEL, routeOllama, testLlmStage } from './llm-fakes.js';

const verified: { purpose: string; reserveAfter: number | undefined }[] = [];

vi.mock('../../src/scanner/verify/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/scanner/verify/index.js')>();
  return {
    ...original,
    buildVerifyContext: () => Promise.resolve({ text: 'context', truncated: false }),
    verifyFinding: (ctx: LlmCallContext, input: VerifyFindingInput): Promise<VerifyOutcome> => {
      if (!ctx.budget.tryDebit('verify_finding')) {
        return Promise.resolve({
          verdict: null,
          verification: 'unverified',
          confidence: input.candidate.confidence,
          rationale: null,
          lines: [],
          failure: { kind: 'budget', message: 'no calls left' },
          calls: [],
        });
      }
      verified.push({ purpose: 'verify_finding', reserveAfter: input.reserveAfter });
      const record = {
        id: `verify-${String(verified.length)}`,
        purpose: 'verify_finding' as const,
        profileId: 'ollama',
        providerOrigin: 'http://127.0.0.1',
        model: ctx.target.model,
        promptHash: 'sha256:verify',
        inputTokens: 100,
        outputTokens: 20,
        usageReported: true,
        latencyMs: 5,
        tokensPerSec: null,
        parseOk: true,
        retryOf: null,
      };
      ctx.onRecord?.(record);
      return Promise.resolve({
        verdict: 'vulnerable',
        verification: 'llm_confirmed',
        confidence: 0.9,
        rationale: 'Reaches the sink.',
        lines: [4],
        failure: null,
        calls: [record],
      });
    },
  };
});

const ORIGIN = 'http://localhost:3000';
/** More candidates than the Standard counter allows. */
const CANDIDATES = BUDGETS.standard.llmCalls + 5;

function candidates(): PlainScanCandidate[] {
  return Array.from({ length: CANDIDATES }, (_, index) => ({
    kind: 'sast' as const,
    ruleId: 'code.eval-non-literal',
    target: `src/file-${String(index)}.js`,
    severity: 'high' as const,
    confidence: 0.7,
    verification: 'unverified' as const,
    title: `eval with a non-literal argument in src/file-${String(index)}.js`,
    hypothesis: 'A value that reaches eval runs as code.',
    recommendation: 'Do not evaluate dynamic code.',
    observations: [{ text: 'line 4', evidenceIds: [`source:src/file-${String(index)}.js:4`] }],
    locations: [{ path: `src/file-${String(index)}.js`, line: 4, column: 3 }],
  }));
}

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;
let server: MockServer;

beforeEach(async () => {
  verified.length = 0;
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  server = await startMockServer();
  await new WorkspaceTrustStore(db).grant(project.root);
});

afterEach(async () => {
  db.close();
  project.cleanup();
  data.cleanup();
  await server.close();
});

describe('RunOrchestrator: verification in SCANNING', () => {
  it('verifies with the calls left, as verify_finding, and leaves the rest unverified', async () => {
    routeOllama(server, {});
    const planner = localOllama(server.origin);
    const llm = testLlmStage({
      profiles: [planner],
      roles: { planner: { profileId: planner.id, model: MODEL }, analyzer: null },
    });
    const scanner: ScannerStage = {
      sast: () =>
        Promise.resolve({
          status: 'completed',
          filesScanned: CANDIDATES,
          filesSkipped: 0,
          candidates: candidates(),
          aborted: false,
        }),
    };
    const { stage: browser } = fakeBrowser({ pages: [fakePage(`${ORIGIN}/`)] });
    const stages = { ...fakeStages(browser).stages, llm, scanner };
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages, workers: 1 });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root }, mode: 'standard' },
      listener,
    );
    const summary = await handle.done;
    expect(summary.status).toBe('completed');
    expect(summary.llm?.status).toBe('ready');

    const calls = summary.llm?.calls ?? {};
    const used = Object.values(calls).reduce((sum, n) => sum + n, 0);
    // Every call of the counter is used; verification took exactly what was left.
    expect(used).toBe(BUDGETS.standard.llmCalls);
    expect(calls['verify_finding']).toBe(verified.length);
    expect(verified.length).toBeGreaterThan(0);
    expect(verified.length).toBeLessThan(CANDIDATES);
    expect(verified.every((call) => call.reserveAfter === 0)).toBe(true);

    expect(summary.scanner?.verification).toEqual({
      confirmed: verified.length,
      rejected: 0,
      unverified: CANDIDATES - verified.length,
    });
    const rows = db.db.select().from(findings).where(eq(findings.runId, summary.runId)).all();
    const scanned = rows.filter((row) => row.category === 'security');
    expect(scanned).toHaveLength(CANDIDATES);
    expect(scanned.filter((row) => row.verification === 'llm_confirmed')).toHaveLength(
      verified.length,
    );
    const recorded = db.db.select().from(aiRuns).where(eq(aiRuns.runId, summary.runId)).all();
    expect(recorded.filter((row) => row.purpose === 'verify_finding')).toHaveLength(
      verified.length,
    );
    // The SCANNING phase reports the LLM status when it ends.
    expect(
      events.some(
        (event) =>
          event.type === 'phase' &&
          event.phase === 'scanning' &&
          event.status === 'done' &&
          event.llm !== undefined,
      ),
    ).toBe(true);
  });
});
