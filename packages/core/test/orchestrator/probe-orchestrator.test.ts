// PROBING in runs (SPEC §3.1, §4.6, §9.7): Deep runs probe after SCANNING and before REPORTING;
// managed `up` services are probed without asking, attached and reused loopback origins only when
// authorised for this run (pre-authorised or answered), never non-loopback ones; an unanswered
// question is withdrawn shortly after PROBING starts; Quick and Standard runs have no PROBING
// phase; probe findings own their exchanges as evidence; the probe summary is persisted inside
// `runs.scanner_json`; a deadline during PROBING keeps the findings and marks probes incomplete.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import {
  ProbeSummarySchema,
  type ProbeAuthorisationRequest,
  type ProbeId,
  type RunEvent,
  type RunSummary,
} from '@verdict/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeStoredRunScore } from '../../src/analysis/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import { evidence, findings, runEvents, runs } from '../../src/db/schema.js';
import {
  RunOrchestrator,
  RunRefusedError,
  type RunPrompts,
  type RunStages,
} from '../../src/orchestrator/index.js';
import type { ProbeStageFactory } from '../../src/orchestrator/probe-run.js';
import {
  findProxyUpstreams,
  type AuthStage,
  type StartedService,
} from '../../src/orchestrator/stages.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import type { BrowserStage } from '../../src/orchestrator/browser-stage.js';
import { createProbeExchange, PROBE_ORDER, probeCandidate } from '../../src/probes/limits.js';
import type {
  ProbeRunInput,
  ProbeRunResult,
  ProbeScopeController,
  ProbeScopeInput,
} from '../../src/probes/types.js';
import type { ScannerStage } from '../../src/scanner/types.js';
import { createRedactor, type Redactor } from '../../src/security/redactor.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import {
  collect,
  fakeBrowser,
  fakePage,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
  phases,
} from './fakes.js';

const MANAGED = 'http://localhost:3000';
const REUSED = 'http://localhost:4000';
const ATTACHED = 'http://127.0.0.1:3999';

interface FakeProbes {
  readonly factory: ProbeStageFactory;
  readonly scopes: ProbeScopeInput[];
  readonly runs: ProbeRunInput[];
}

/** A probe stage whose scope keeps managed and authorised origins, and that finds one XSS. */
function fakeProbes(
  run: (input: ProbeRunInput) => Promise<ProbeRunResult> = (input) => Promise.resolve(found(input)),
): FakeProbes {
  const scopes: ProbeScopeInput[] = [];
  const runs: ProbeRunInput[] = [];
  const factory: ProbeStageFactory = () => ({
    createScope(input): ProbeScopeController {
      scopes.push(input);
      const origins = input.runOrigins.filter(
        (origin) => input.managedOrigins.includes(origin) || input.authorisedOrigins.has(origin),
      );
      const has = (url: string | URL): boolean => origins.includes(new URL(url).origin);
      return {
        origins,
        decisions: [],
        hostPins: {},
        has,
        assertTarget: (url) => new URL(url),
        allowPost: () => undefined,
      };
    },
    createClients: () => ({
      forProbe: () => ({
        http: { get: () => Promise.reject(new Error('no traffic in this test')) },
        browser: null,
      }),
      close: () => Promise.resolve(),
    }),
    run: (input) => {
      runs.push(input);
      return run(input);
    },
  });
  return { factory, scopes, runs };
}

/**
 * The orchestrator runs one check per stage call. The reflected XSS check finds one marker on the
 * first in-scope origin; every other check completes with nothing.
 */
function found(
  input: ProbeRunInput,
  status: 'completed' | 'incomplete' = 'completed',
  where: { readonly path?: string; readonly query?: string; readonly redactor?: Redactor } = {},
): ProbeRunResult {
  const id = input.probes?.[0] ?? 'reflected_xss';
  if (id !== 'reflected_xss') {
    return {
      status: 'completed',
      probes: [{ id, status: 'completed', candidates: [], requests: 0 }],
      requests: 0,
    };
  }
  const origin = input.scope.origins[0] ?? MANAGED;
  const path = where.path ?? '/search';
  const redactor = where.redactor ?? createRedactor({});
  const exchange = createProbeExchange(
    {
      probe: 'reflected_xss',
      method: 'GET',
      url: `${origin}${path}?${where.query ?? 'q=marker'}`,
      status: 200,
      headers: { 'content-type': 'text/html', 'set-cookie': 'sid=secret' },
      body: '<p><vrdct-0123456789ab></p>',
      durationMs: 3,
    },
    redactor,
  );
  const candidate = probeCandidate('reflected_xss', {
    origin,
    target: `${origin}${path}`,
    title: 'Reflected XSS marker',
    hypothesis: 'The query value is written into the page unescaped.',
    recommendation: 'Escape the value.',
    observations: [{ text: 'The marker tag came back raw.' as never, exchanges: [0] }],
    exchanges: [exchange],
  });
  const probes = [
    {
      id: 'reflected_xss' as const,
      status: 'completed' as const,
      candidates: [candidate],
      requests: 2,
    },
  ];
  const result: ProbeRunResult =
    status === 'completed'
      ? { status, probes, requests: 2 }
      : {
          status,
          reason: 'deadline',
          probes: [
            {
              id: 'reflected_xss',
              status: 'incomplete',
              reason: 'deadline',
              candidates: [candidate],
              requests: 2,
            },
          ],
          requests: 2,
        };
  return result;
}

/**
 * Every check returns at once except `id`, which waits for the probe budget to end (then reports
 * nothing more, completed) or, with `respectSignal` false, never returns. With `cancel`, it
 * cancels the run first.
 */
function hangAt(
  id: ProbeId,
  respectSignal: boolean,
  cancel = false,
): (input: ProbeRunInput) => Promise<ProbeRunResult> {
  return (input) => {
    if (input.probes?.[0] !== id) return Promise.resolve(found(input));
    if (cancel) current?.cancel(input.runId);
    if (!respectSignal) return new Promise<ProbeRunResult>(() => undefined);
    return new Promise<ProbeRunResult>((resolve) => {
      const stop = (): void => {
        resolve(found(input));
      };
      if (input.budget.signal.aborted) stop();
      else input.budget.signal.addEventListener('abort', stop, { once: true });
    });
  };
}

const SECRET = 'Zx9#Qa7!Lp2@vK4$';

/** SAST finds nothing and the audit has no consent: SCANNING completes at once. */
const QUIET_SCANNER: ScannerStage = {
  sast: () =>
    Promise.resolve({
      status: 'completed',
      filesScanned: 1,
      filesSkipped: 0,
      candidates: [],
      aborted: false,
    }),
  audit: () =>
    Promise.resolve({ status: 'not_run', reason: 'no_consent', advisories: [], candidates: [] }),
};

let db: DatabaseService;
/** The orchestrator of the run in progress (a probe stage can cancel it). */
let current: RunOrchestrator | undefined;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(async () => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  await new WorkspaceTrustStore(db).grant(project.root);
});

afterEach(() => {
  db.close();
  project.cleanup();
  data.cleanup();
});

interface RunInput {
  readonly mode?: 'quick' | 'standard' | 'deep';
  readonly browser?: BrowserStage;
  readonly auth?: AuthStage;
  readonly ownsListener?: (origin: string) => Promise<boolean>;
  readonly proxyUpstreams?: Readonly<Record<string, readonly string[]>>;
  readonly extraSecrets?: readonly string[];
  readonly probes?: FakeProbes;
  readonly attach?: boolean;
  readonly probeOrigins?: string[];
  readonly probeOnly?: string[];
  readonly prompts?: RunPrompts;
  readonly services?: readonly StartedService[];
  readonly totalMs?: number;
  readonly reportMs?: number;
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
}

async function run(input: RunInput = {}): Promise<{ summary: RunSummary; events: RunEvent[] }> {
  const origin = input.attach === true ? ATTACHED : MANAGED;
  const browser = input.browser ?? fakeBrowser({ pages: [fakePage(`${origin}/`)] }).stage;
  const base = fakeStages(
    browser,
    input.services === undefined ? {} : { services: input.services },
  ).stages;
  const ownsListener = input.ownsListener;
  const proxyUpstreams = input.proxyUpstreams;
  const stages: RunStages = {
    ...base,
    ...(ownsListener === undefined
      ? {}
      : {
          createApp: (appInput) => ({ ...base.createApp(appInput), ownsListener }),
        }),
    ...(proxyUpstreams === undefined
      ? {}
      : {
          discover: async (discoveryInput) => ({
            ...(await base.discover(discoveryInput)),
            proxyUpstreams,
          }),
        }),
    ...(input.auth === undefined ? {} : { auth: input.auth }),
    scanner: QUIET_SCANNER,
    ...(input.probes === undefined ? {} : { probes: input.probes.factory }),
    ...(input.resolveHost === undefined ? {} : { resolveHost: input.resolveHost }),
  };
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages,
    workers: 1,
    ...(input.extraSecrets === undefined ? {} : { extraSecrets: input.extraSecrets }),
    ...(input.totalMs === undefined ? {} : { totalMs: input.totalMs }),
    phaseBudgets: { reportMs: input.reportMs ?? 500 },
  });
  current = orchestrator;
  const { events, listener } = collect();
  const handle = await orchestrator.start(
    {
      target:
        input.attach === true
          ? { kind: 'attach', url: `${ATTACHED}/` }
          : { kind: 'managed', projectPath: project.root },
      mode: input.mode ?? 'deep',
      ...(input.probeOrigins === undefined ? {} : { probeOrigins: input.probeOrigins }),
      ...(input.probeOnly === undefined ? {} : { probeOnly: input.probeOnly }),
    },
    listener,
    input.prompts,
  );
  const summary = await handle.done;
  return { summary, events };
}

function storedProbes(runId: string): unknown {
  const row = db.db
    .select({ scanner: runs.scannerJson })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();
  if (row?.scanner === null || row === undefined) return null;
  return (JSON.parse(row.scanner) as { probes?: unknown }).probes ?? null;
}

function questions(events: readonly RunEvent[]): ProbeAuthorisationRequest[] {
  return events.flatMap((event) =>
    event.type === 'log' && event.probeAuthorisation !== undefined
      ? [event.probeAuthorisation]
      : [],
  );
}

describe('RunOrchestrator: PROBING', () => {
  it('probes a managed service after SCANNING without asking and persists everything', async () => {
    const probes = fakeProbes();
    const asked: string[] = [];
    const { summary, events } = await run({
      probes,
      prompts: {
        authoriseProbes: (request) => {
          asked.push(request.origin);
          return Promise.resolve(true);
        },
      },
    });
    expect(summary.status).toBe('completed');
    expect(asked).toEqual([]);
    expect(questions(events)).toEqual([]);

    const order = phases(events);
    const scanned = order.indexOf('scanning:done');
    const started = order.indexOf('probing:started');
    const done = order.indexOf('probing:done');
    expect(scanned).toBeGreaterThan(-1);
    expect(started).toBeGreaterThan(scanned);
    expect(done).toBeGreaterThan(started);
    expect(order.indexOf('reporting:started')).toBeGreaterThan(done);
    // The score is recomputed after PROBING.
    const lastScore = events.map((event) => event.type).lastIndexOf('score_updated');
    const probingDone = events.findIndex(
      (event) => event.type === 'phase' && event.phase === 'probing' && event.status === 'done',
    );
    expect(lastScore).toBeGreaterThan(-1);
    expect(lastScore).toBeLessThan(probingDone);

    expect(probes.scopes).toHaveLength(1);
    expect(probes.scopes[0]?.managedOrigins).toEqual([MANAGED]);
    expect(probes.runs[0]?.scope.origins).toEqual([MANAGED]);

    const probeSummary = summary.scanner?.probes;
    expect(ProbeSummarySchema.parse(probeSummary)).toEqual(probeSummary);
    expect(probeSummary).toMatchObject({
      status: 'completed',
      origins: [{ origin: MANAGED, status: 'managed' }],
      requests: 2,
    });
    // One stage call per check, in run order; each check's findings are reported as it returns.
    expect(probes.runs.map((input) => input.probes)).toEqual(PROBE_ORDER.map((id) => [id]));
    expect(probeSummary?.probes.map((probe) => probe.id)).toEqual([...PROBE_ORDER]);
    expect(probeSummary?.probes.find((probe) => probe.id === 'reflected_xss')).toEqual({
      id: 'reflected_xss',
      status: 'completed',
      requests: 2,
      findings: 1,
    });
    expect(storedProbes(summary.runId)).toEqual(probeSummary);

    const finding = summary.findings?.find((entry) => entry.source === 'probe');
    expect(finding).toMatchObject({
      category: 'security',
      severity: 'high',
      ruleId: 'probe.xss.reflected',
      target: `${MANAGED}/search`,
      verification: 'deterministic',
    });
    if (finding === undefined) throw new Error('no probe finding');
    const rows = db.db
      .select()
      .from(evidence)
      .where(and(eq(evidence.ownerKind, 'finding'), eq(evidence.ownerId, finding.id)))
      .all();
    expect(rows.map((row) => row.kind)).toEqual(['http_response']);
    // The exchange never carries the cookie the response set.
    expect(rows[0]?.pathOrJson).not.toContain('sid=secret');
    const stored = db.db.select().from(findings).where(eq(findings.id, finding.id)).get();
    expect(stored?.groupKey).toBe(`probe:probe.xss.reflected:${MANAGED}/search`);
    const observations = JSON.parse(stored?.observationsJson ?? '[]') as {
      evidenceIds: string[];
    }[];
    expect(observations[0]?.evidenceIds).toEqual([rows[0]?.id]);

    // The stored phase events include PROBING.
    const stages = db.db
      .select({ payload: runEvents.payloadJson })
      .from(runEvents)
      .where(eq(runEvents.runId, summary.runId))
      .all()
      .map((row) => JSON.parse(row.payload) as RunEvent)
      .filter((event) => event.type === 'phase' && event.phase === 'probing');
    expect(stages.length).toBe(2);
    expect(computeStoredRunScore(db, summary.runId)).toEqual(summary.score);
  });

  it.each(['quick', 'standard'] as const)('%s runs have no PROBING phase', async (mode) => {
    const probes = fakeProbes();
    const { summary, events } = await run({ mode, probes });
    expect(phases(events).some((entry) => entry.startsWith('probing'))).toBe(false);
    expect(probes.scopes).toEqual([]);
    if (mode === 'standard') {
      expect(summary.scanner?.probes).toEqual({
        status: 'not_run',
        reason: 'mode',
        origins: [],
        probes: [],
        requests: 0,
      });
    }
  });

  it('does not probe an attached origin without authorisation and says so', async () => {
    const probes = fakeProbes();
    const { summary, events } = await run({
      attach: true,
      probes,
      // A front end that never answers: the question is withdrawn at PROBING.
      prompts: { authoriseProbes: () => new Promise<boolean>(() => undefined) },
    });
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes).toMatchObject({
      status: 'not_run',
      reason: 'not_authorised',
      origins: [{ origin: ATTACHED, status: 'not_answered' }],
      requests: 0,
    });
    const [request] = questions(events);
    expect(request).toMatchObject({
      origin: ATTACHED,
      kind: 'attached',
      methods: ['GET', 'HEAD', 'POST'],
      loginAttempts: 20,
    });
    expect(request?.probes.map((probe) => probe.id)).toEqual([
      'verbose_errors',
      'reflected_xss',
      'open_redirect',
      'idor',
      'auth_bypass',
      'rate_limit',
    ]);
    expect(request?.answerByMs).toBeGreaterThanOrEqual(0);
    expect(
      events.some(
        (event) => event.type === 'log' && event.message.includes('withdrawn: no answer'),
      ),
    ).toBe(true);
  }, 20_000);

  it('probes a pre-authorised attached origin without asking', async () => {
    const probes = fakeProbes();
    const asked: string[] = [];
    const { summary } = await run({
      attach: true,
      probes,
      probeOrigins: [`${ATTACHED}/`],
      prompts: {
        authoriseProbes: (request) => {
          asked.push(request.origin);
          return Promise.resolve(false);
        },
      },
    });
    expect(asked).toEqual([]);
    expect(probes.runs[0]?.scope.origins).toEqual([ATTACHED]);
    expect(summary.scanner?.probes?.origins).toEqual([
      { origin: ATTACHED, status: 'pre_authorised' },
    ]);
    expect(summary.scanner?.probes?.status).toBe('completed');
  });

  it('records a pre-authorised origin outside the run as not in the origin set', async () => {
    const probes = fakeProbes();
    const { summary } = await run({ probes, probeOrigins: ['http://127.0.0.1:9'] });
    expect(summary.scanner?.probes?.origins).toEqual([
      { origin: MANAGED, status: 'managed' },
      { origin: 'http://127.0.0.1:9', status: 'not_in_origin_set' },
    ]);
    expect(probes.runs[0]?.scope.origins).toEqual([MANAGED]);
  });

  it.each([
    'http://10.0.0.7:3000',
    'http://example.test:3000',
    'http://0.0.0.0:3000',
    'http://127.0.0.1:3000/admin',
    'http://user:pw@127.0.0.1:3000',
    'http://127.0.0.1:3000/?q=1',
    'ftp://127.0.0.1',
  ])('refuses the run for the probe origin %s', async (origin) => {
    await expect(run({ probes: fakeProbes(), probeOrigins: [origin] })).rejects.toSatisfy(
      (error: unknown) => error instanceof RunRefusedError && error.code === 'invalid_target',
    );
    expect(db.db.select().from(runs).all()).toEqual([]);
  });

  it('asks about a reused service; a declined one is not probed, an authorised one is', async () => {
    const services: StartedService[] = [
      {
        name: 'web',
        status: 'up',
        origin: MANAGED,
        servesHtml: true,
        error: undefined,
        stderrTail: [],
      },
      {
        name: 'api',
        status: 'reused',
        origin: REUSED,
        servesHtml: false,
        error: undefined,
        stderrTail: [],
      },
    ];
    for (const answer of [false, true]) {
      const probes = fakeProbes();
      const asked: ProbeAuthorisationRequest[] = [];
      const { summary } = await run({
        probes,
        services,
        prompts: {
          authoriseProbes: (request) => {
            asked.push(request);
            return Promise.resolve(answer);
          },
        },
      });
      expect(asked.map((request) => [request.origin, request.kind])).toEqual([[REUSED, 'reused']]);
      expect(summary.scanner?.probes?.origins).toEqual([
        { origin: MANAGED, status: 'managed' },
        { origin: REUSED, status: answer ? 'answered' : 'declined' },
      ]);
      expect(probes.runs[0]?.scope.origins).toEqual(answer ? [MANAGED, REUSED] : [MANAGED]);
    }
  });

  it('only a literal true authorises (untyped front ends)', async () => {
    const probes = fakeProbes();
    const { summary } = await run({
      attach: true,
      probes,
      prompts: { authoriseProbes: () => Promise.resolve('yes' as unknown as boolean) },
    });
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes?.origins).toEqual([{ origin: ATTACHED, status: 'declined' }]);
  });

  it('a deadline in PROBING keeps the findings and marks the probes incomplete', async () => {
    const probes = fakeProbes(hangAt('open_redirect', true));
    const { summary, events } = await run({ probes, totalMs: 4_000, reportMs: 500 });
    // PROBING got only what was left of the run: its budget ends with the run's deadline.
    expect(phases(events)).toContain('probing:started');
    // Incomplete probes make the security sub-score partial.
    expect(JSON.stringify(summary.score)).toContain('"probesIncomplete":true');
    expect(summary.scanner?.probes).toMatchObject({ status: 'incomplete', reason: 'deadline' });
    const listed = summary.scanner?.probes?.probes ?? [];
    expect(listed.find((probe) => probe.id === 'reflected_xss')?.findings).toBe(1);
    expect(listed.find((probe) => probe.id === 'open_redirect')?.status).toBe('completed');
    expect(listed.find((probe) => probe.id === 'rate_limit')).toMatchObject({
      status: 'not_run',
      reason: 'deadline',
    });
    expect(summary.findings?.some((finding) => finding.source === 'probe')).toBe(true);
    expect(storedProbes(summary.runId)).toEqual(summary.scanner?.probes);
    expect(computeStoredRunScore(db, summary.runId)).toEqual(summary.score);
  }, 20_000);

  it('a cancel in PROBING keeps the findings and reports the probes cancelled', async () => {
    const probes = fakeProbes(hangAt('open_redirect', true, true));
    const { summary } = await run({ probes });
    expect(summary.status).toBe('cancelled');
    expect(summary.scanner?.probes).toMatchObject({ status: 'incomplete', reason: 'cancelled' });
    expect(summary.findings?.some((finding) => finding.source === 'probe')).toBe(true);
  }, 20_000);

  it('keeps earlier findings when a later check ignores the deadline', async () => {
    // The open-redirect check never returns: the run waits only the stop grace for it.
    const probes = fakeProbes(hangAt('open_redirect', false));
    const { summary } = await run({ probes, totalMs: 4_000, reportMs: 500 });
    expect(summary.findings?.filter((finding) => finding.source === 'probe')).toHaveLength(1);
    const listed = summary.scanner?.probes?.probes ?? [];
    expect(listed.find((probe) => probe.id === 'reflected_xss')).toMatchObject({
      status: 'completed',
      findings: 1,
    });
    expect(listed.find((probe) => probe.id === 'open_redirect')).toMatchObject({
      status: 'incomplete',
      findings: 0,
    });
    expect(summary.scanner?.probes?.status).toBe('incomplete');
    expect(ProbeSummarySchema.parse(summary.scanner?.probes)).toEqual(summary.scanner?.probes);
  }, 20_000);

  it('masks a percent-encoded secret in the target, group key, evidence and steps', async () => {
    const encoded = encodeURIComponent(SECRET);
    const probes = fakeProbes((input) =>
      Promise.resolve(
        found(input, 'completed', {
          path: `/files/${encoded}`,
          query: `token=${encoded}&q=marker`,
          redactor: createRedactor({ dynamicSecrets: [SECRET] }),
        }),
      ),
    );
    const { summary } = await run({ probes, extraSecrets: [SECRET] });
    const finding = summary.findings?.find((entry) => entry.source === 'probe');
    if (finding === undefined) throw new Error('no probe finding');
    const stored = db.db.select().from(findings).where(eq(findings.id, finding.id)).get();
    const rows = db.db
      .select()
      .from(evidence)
      .where(and(eq(evidence.ownerKind, 'finding'), eq(evidence.ownerId, finding.id)))
      .all();
    const published = JSON.stringify({ finding, stored, rows });
    expect(published).not.toContain(SECRET);
    expect(published).not.toContain(encoded);
    expect(published.toLowerCase()).not.toContain(encoded.toLowerCase());
    expect(finding.target).toMatch(/^http:\/\/localhost:3000\/files\/\[REDACTED:[0-9a-f]{16}\]$/);
    expect(stored?.groupKey).toBe(`probe:probe.xss.reflected:${finding.target ?? ''}`);
  });

  it('asks before probing a managed service whose listener was replaced', async () => {
    for (const owned of [true, false]) {
      const probes = fakeProbes();
      const asked: ProbeAuthorisationRequest[] = [];
      const { summary } = await run({
        probes,
        ownsListener: () => Promise.resolve(owned),
        prompts: {
          authoriseProbes: (request) => {
            asked.push(request);
            return Promise.resolve(false);
          },
        },
      });
      if (owned) {
        expect(asked).toEqual([]);
        expect(summary.scanner?.probes?.origins).toEqual([{ origin: MANAGED, status: 'managed' }]);
        expect(probes.runs).not.toEqual([]);
      } else {
        // Another process holds the port now: asked like a reused service, declined, not probed.
        expect(asked.map((request) => [request.origin, request.kind])).toEqual([
          [MANAGED, 'reused'],
        ]);
        expect(summary.scanner?.probes?.origins).toEqual([{ origin: MANAGED, status: 'declined' }]);
        expect(probes.runs).toEqual([]);
      }
    }
  });

  it('asks before probing a managed service that proxies to a non-loopback upstream', async () => {
    const probes = fakeProbes();
    const asked: ProbeAuthorisationRequest[] = [];
    const { summary, events } = await run({
      probes,
      proxyUpstreams: { web: ['https://api.staging.example'] },
      prompts: {
        authoriseProbes: (request) => {
          asked.push(request);
          return Promise.resolve(false);
        },
      },
    });
    expect(asked.map((request) => [request.origin, request.kind])).toEqual([[MANAGED, 'attached']]);
    // The question names the known upstream, so a confirmation can disclose it.
    expect(asked[0]?.upstreams).toEqual(['https://api.staging.example']);
    expect(summary.scanner?.probes).toMatchObject({
      status: 'not_run',
      reason: 'not_authorised',
      origins: [{ origin: MANAGED, status: 'declined' }],
    });
    expect(probes.runs).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.type === 'log' &&
          event.message.includes('forwards requests to https://api.staging.example'),
      ),
    ).toBe(true);
  });

  it.each([
    [[], 'not_answered'],
    [['http://127.0.0.1:9'], 'not_answered'],
    [[MANAGED], 'managed'],
  ] as const)(
    'probes a managed service only inside a probe origin limit (%j)',
    async (only, status) => {
      const probes = fakeProbes();
      const { summary } = await run({ probes, probeOnly: [...only] });
      expect(summary.scanner?.probes?.origins).toContainEqual({ origin: MANAGED, status });
      expect(probes.runs.length > 0).toBe(status === 'managed');
    },
  );

  it('probes a proxied managed service when it is pre-authorised', async () => {
    const probes = fakeProbes();
    const { summary } = await run({
      probes,
      proxyUpstreams: { web: ['https://api.staging.example'] },
      probeOrigins: [MANAGED],
    });
    expect(summary.scanner?.probes?.origins).toEqual([
      { origin: MANAGED, status: 'pre_authorised' },
    ]);
    expect(probes.runs[0]?.scope.origins).toEqual([MANAGED]);
  });

  it.each(['keyring', 'session'] as const)(
    'collects the logged-in surface for the probes (%s login state)',
    async (persistence) => {
      const probes = fakeProbes();
      const crawls: unknown[] = [];
      const { stage: base } = fakeBrowser({ pages: [fakePage(`${MANAGED}/`)] });
      const browser: BrowserStage = {
        ...base,
        async crawl(pool, options) {
          crawls.push(options.storageState);
          if (options.storageState === undefined) return base.crawl(pool, options);
          // Only a logged-in user sees the logout form and the links to their own orders.
          const page = fakePage(`${MANAGED}/orders`, {
            forms: [],
            queryLinks: [
              { url: `${MANAGED}/search?q=x`, pageUrl: `${MANAGED}/orders`, params: ['q'] },
            ],
            sessionLinks: [
              {
                url: `${MANAGED}/logout`,
                pageUrl: `${MANAGED}/orders`,
                via: 'form',
                method: 'POST',
                label: 'Sign out',
              },
            ],
          });
          options.onPage(page);
          return { pages: [page], cancelled: false, skippedByLimit: 0, durationMs: 1 };
        },
      };
      // A keyring login is saved to a file; a session-only one stays in memory and is handed over
      // as is.
      const state =
        persistence === 'keyring'
          ? join(data.dir, 'state.json')
          : {
              cookies: [
                {
                  name: 'sid',
                  value: 'session-7f3a',
                  domain: 'localhost',
                  path: '/',
                  expires: -1,
                  httpOnly: true,
                  secure: false,
                  sameSite: 'Lax' as const,
                },
              ],
              origins: [],
            };
      const auth: AuthStage = {
        credentials: {
          load: () => Promise.resolve({ username: 'alice@example.test', password: 'fixture-pass' }),
          persistence,
        },
        loginSpec: {
          path: '/login',
          username: { by: 'label', text: 'Email' },
          password: { by: 'label', text: 'Password' },
        },
        bootstrap: () =>
          Promise.resolve({ status: 'ok', storageState: state, origins: [MANAGED], cookies: 1 }),
      };
      const { summary } = await run({ probes, browser, auth });
      expect(crawls).toEqual([undefined, state]);
      const surface = probes.runs[0]?.surface;
      expect(surface?.sessionLinks.map((link) => link.url)).toEqual([`${MANAGED}/logout`]);
      expect(surface?.pages.find((page) => page.url === `${MANAGED}/orders`)?.authenticated).toBe(
        true,
      );
      expect(surface?.hasCredentials).toBe(true);
      // The logged-in pages are not recorded as run pages.
      expect(summary.pages.map((page) => page.url)).toEqual([`${MANAGED}/`]);
      expect(JSON.stringify(surface)).not.toContain('fixture-pass');
      expect(JSON.stringify(surface)).not.toContain('session-7f3a');
    },
  );

  it('pins the name of a managed origin once, before PROBING, to its loopback address', async () => {
    const probes = fakeProbes();
    const resolved: string[] = [];
    const { summary } = await run({
      probes,
      resolveHost: (hostname) => {
        resolved.push(hostname);
        return Promise.resolve(['127.0.0.1']);
      },
    });
    expect(resolved).toEqual(['localhost']);
    expect(probes.scopes[0]?.hostPins).toEqual({ localhost: '127.0.0.1' });
    expect(summary.scanner?.probes?.origins).toEqual([{ origin: MANAGED, status: 'managed' }]);
  });

  it('does not probe a managed origin whose name resolves to a non-loopback address', async () => {
    const probes = fakeProbes();
    const { summary } = await run({
      probes,
      resolveHost: () => Promise.resolve(['127.0.0.1', '203.0.113.7']),
    });
    expect(probes.scopes).toEqual([]);
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes).toMatchObject({
      status: 'not_run',
      reason: 'non_loopback',
      origins: [{ origin: MANAGED, status: 'non_loopback' }],
      requests: 0,
    });
  });

  it('a run stopped before PROBING reports the probes not run', async () => {
    const probes = fakeProbes();
    const { stage: browser } = fakeBrowser({ pages: [fakePage(`${MANAGED}/`)], pageDelayMs: 50 });
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages: { ...fakeStages(browser).stages, scanner: QUIET_SCANNER, probes: probes.factory },
      workers: 1,
    });
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root }, mode: 'deep' },
      (event) => {
        if (event.type === 'page_discovered') handle.cancel();
      },
    );
    const summary = await handle.done;
    expect(probes.runs).toEqual([]);
    expect(summary.scanner?.probes).toMatchObject({ status: 'not_run', reason: 'cancelled' });
  }, 20_000);

  it('a Deep run whose app did not start reports app_not_started', async () => {
    const probes = fakeProbes();
    const { summary } = await run({
      probes,
      services: [
        {
          name: 'web',
          status: 'failed',
          origin: undefined,
          servesHtml: true,
          error: 'boom',
          stderrTail: [],
        },
      ],
    });
    expect(probes.scopes).toEqual([]);
    expect(summary.scanner?.probes).toMatchObject({ status: 'not_run', reason: 'app_not_started' });
  });
});

describe('findProxyUpstreams', () => {
  it('finds non-loopback dev-server proxy upstreams and ignores loopback and comment links', async () => {
    mkdirSync(join(project.root, 'web'), { recursive: true });
    writeFileSync(
      join(project.root, 'web', 'vite.config.ts'),
      [
        '// https://vitejs.dev/config/',
        'export default defineConfig({',
        "  server: { proxy: { '/api': { target: 'https://api.staging.example', changeOrigin: true },",
        "    '/local': 'http://127.0.0.1:4000' } },",
        '});',
      ].join('\n'),
    );
    writeFileSync(
      join(project.root, 'package.json'),
      JSON.stringify({ name: 'demo', proxy: 'http://backend.internal:8080' }),
    );
    const paths = await PathPolicy.create(project.root);
    const found = await findProxyUpstreams(paths, [
      { name: 'web', cwd: 'web' },
      { name: 'root', cwd: '.' },
      { name: 'none', cwd: 'missing' },
    ]);
    expect(found).toEqual({
      web: ['https://api.staging.example'],
      root: ['http://backend.internal:8080'],
    });
  });
});
