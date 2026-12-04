import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { RunEvent, RunSummary } from '@verdict/shared';
import { SessionConsents } from '../../src/ai/consent.js';
import { createProviderHttpClient, type GateHttpClient } from '../../src/ai/profiles/gate.js';
import type { ProviderProfile } from '../../src/ai/profiles/types.js';
import type { DatabaseService } from '../../src/db/database.js';
import { aiRuns, runEvents } from '../../src/db/schema.js';
import { normaliseOrigin } from '../../src/network/origin-set.js';
import {
  RunOrchestrator,
  type LlmStage,
  type RunPrompts,
  type RunStages,
} from '../../src/orchestrator/index.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { startMockServer, type MockServer } from '../ai/providers/mock-server.js';
import {
  fakeBrowser,
  fakePage,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
  phases,
  SEEDED_SECRET,
  type FakeBrowserOptions,
} from './fakes.js';
import {
  batchFrames,
  CLOUD_ANTHROPIC,
  contentFrame,
  doneFrame,
  inferenceKinds,
  localOllama,
  MODEL,
  ndjsonDone,
  PLAN_TEXT,
  routeOllama,
  SPECS,
  specJson,
  streamOf,
  testCalibrator,
  testLlmStage,
} from './llm-fakes.js';

const SEEDED_KEY = 'sk-test-SEEDEDKEY-7f1e2d3c4b5a69788796';

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;
let server: MockServer;

beforeEach(async () => {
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

const site = [
  fakePage('http://localhost:3000/'),
  fakePage('http://localhost:3000/about', { index: 1, depth: 1 }),
  fakePage('http://localhost:3000/contact', { index: 2, depth: 1 }),
];

const LLM_SLUGS = SPECS.map((spec) => spec.slug);

function plannerOnly(profile: ProviderProfile = localOllama(server.origin)): LlmStage {
  return testLlmStage({
    profiles: [profile],
    roles: { planner: { profileId: profile.id, model: MODEL }, analyzer: null },
  });
}

interface RunOptions {
  readonly llm: LlmStage;
  readonly browser?: Partial<FakeBrowserOptions>;
  readonly workers?: number;
  readonly totalMs?: number;
  readonly reportMs?: number;
  readonly prompts?: RunPrompts;
  readonly onEvent?: (event: RunEvent) => void;
  readonly stages?: (stages: RunStages) => RunStages;
}

async function run(options: RunOptions): Promise<{
  summary: RunSummary;
  events: RunEvent[];
  runId: string;
  specsRun: string[];
}> {
  const browser = fakeBrowser({ pages: site, ...options.browser });
  const base = fakeStages(browser.stage).stages;
  const stages = { ...(options.stages?.(base) ?? base), llm: options.llm };
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages,
    workers: options.workers ?? 2,
    ...(options.totalMs === undefined ? {} : { totalMs: options.totalMs }),
    ...(options.reportMs === undefined ? {} : { phaseBudgets: { reportMs: options.reportMs } }),
  });
  const events: RunEvent[] = [];
  const handle = await orchestrator.start(
    { target: { kind: 'managed', projectPath: project.root } },
    (event) => {
      events.push(event);
      options.onEvent?.(event);
    },
    options.prompts,
  );
  const summary = await handle.done;
  return { summary, events, runId: handle.runId, specsRun: browser.state.specsRun };
}

function aiRows(runId: string): (typeof aiRuns.$inferSelect)[] {
  return db.db.select().from(aiRuns).where(eq(aiRuns.runId, runId)).all();
}

function eventIndex(events: readonly RunEvent[], test: (event: RunEvent) => boolean): number {
  return events.findIndex(test);
}

describe('LLM pipeline: PLANNING → GENERATING → RUNNING', () => {
  it('runs the first generated spec before generation has finished', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 5_000);
    });
    routeOllama(server, {
      generate: [
        streamOf([...batchFrames(SPECS), doneFrame()], { gate: { afterFrame: 1, wait: held } }),
      ],
    });
    const sixPages = [
      ...site,
      ...['/p4', '/p5', '/p6'].map((path, i) =>
        fakePage(`http://localhost:3000${path}`, { index: 3 + i, depth: 1 }),
      ),
    ];
    const { summary, events, runId, specsRun } = await run({
      llm: plannerOnly(),
      browser: { pages: sixPages, pageDelayMs: 40 },
      onEvent: (event) => {
        if (event.type === 'test_started' && event.testId === 'home-heading') release();
      },
    });

    expect(summary.status).toBe('completed');
    expect(summary.llm).toMatchObject({ status: 'ready', cloudModel: false });
    const sequence = phases(events);
    // Planning starts after the first five pages, while the crawler is still going.
    expect(sequence.indexOf('planning:started')).toBeLessThan(sequence.indexOf('crawling:done'));
    expect(sequence.indexOf('generating:started')).toBeGreaterThan(
      sequence.indexOf('planning:done'),
    );
    // The event log proves the overlap: the first spec starts before generation is done.
    const firstSpec = eventIndex(
      events,
      (event) => event.type === 'test_started' && event.testId === 'home-heading',
    );
    const generationDone = eventIndex(
      events,
      (event) => event.type === 'phase' && event.phase === 'generating' && event.status === 'done',
    );
    expect(firstSpec).toBeGreaterThan(-1);
    expect(firstSpec).toBeLessThan(generationDone);
    expect(specsRun.filter((slug) => LLM_SLUGS.includes(slug)).sort()).toEqual(
      [...LLM_SLUGS].sort(),
    );
    expect(summary.metrics).toMatchObject({ generatedSpecs: 3, calibratedEstimate: 25 });
    expect(summary.metrics.tokensPerSec).toBe(500);

    const rows = aiRows(runId);
    expect(rows.map((row) => row.purpose)).toEqual(['calibrate', 'plan', 'generate']);
    for (const row of rows) {
      expect(row).toMatchObject({ profileId: 'ollama', model: MODEL, parseOk: true });
      expect(row.providerOrigin).toBe(server.origin);
      expect(row.promptHash).not.toBe('');
    }
    expect(rows.find((row) => row.purpose === 'generate')).toMatchObject({
      outputTokens: 500,
      usageReported: true,
    });
    expect(events.some((event) => event.type === 'llm_token' && event.purpose === 'generate')).toBe(
      true,
    );
  });

  it('keeps the specs validated before a mid-stream failure and drops duplicates after the retry', async () => {
    const twoThenDrop = batchFrames(SPECS).slice(0, 3);
    routeOllama(server, {
      generate: [
        streamOf(twoThenDrop, { after: 'disconnect' }),
        streamOf([...batchFrames(SPECS), doneFrame()]),
      ],
    });
    const { summary, runId, specsRun, events } = await run({ llm: plannerOnly() });

    expect(summary.status).toBe('completed');
    // Each generated spec ran exactly once: the two from before the failure were not repeated.
    for (const slug of LLM_SLUGS) {
      expect(specsRun.filter((ran) => ran === slug)).toHaveLength(1);
    }
    const generateRows = aiRows(runId).filter((row) => row.purpose === 'generate');
    expect(generateRows).toHaveLength(2);
    expect(generateRows[0]?.parseOk).toBe(false);
    expect(generateRows[1]?.retryOf).toBe(generateRows[0]?.id);
    // The debited retry names the specs already accepted.
    const generateRequests = server.requests.filter((request) =>
      request.body.includes('Generate functional browser tests'),
    );
    expect(generateRequests).toHaveLength(2);
    expect(generateRequests[1]?.body).toContain('home-heading');
    expect(generateRequests[1]?.body).toContain('about-team');
    expect(generateRequests[0]?.body).not.toContain('home-heading');
    expect(summary.llm?.calls).toEqual({ calibrate: 1, plan: 1, generate: 2 });
    expect(
      events.some((event) => event.type === 'log' && event.message.includes('2 duplicate slug')),
    ).toBe(true);
  });

  it('cancels queued specs at the global deadline and records accepted ones as skipped', async () => {
    routeOllama(server, {
      generate: [streamOf(batchFrames(SPECS).slice(0, 3), { after: 'stall' })],
    });
    const started = Date.now();
    const { summary, events } = await run({
      llm: plannerOnly(),
      workers: 1,
      browser: { specDelayMs: 60_000 },
      totalMs: 3_000,
      reportMs: 500,
    });
    expect(Date.now() - started).toBeLessThan(8_000);

    expect(summary).toMatchObject({
      status: 'completed',
      partial: true,
      partialReason: 'deadline',
    });
    const finished = new Map(
      events.flatMap((event) =>
        event.type === 'test_finished' ? [[event.testId, event.result.status] as const] : [],
      ),
    );
    expect(finished.get('home-heading')).toBe('skipped');
    expect(finished.get('about-team')).toBe('skipped');
    expect(finished.has('contact-form')).toBe(false);
    expect([...finished.values()].every((status) => status === 'skipped')).toBe(true);
  });
});

describe('LLM pipeline: provider problems', () => {
  async function deadOrigin(): Promise<string> {
    const dead = await startMockServer();
    await dead.close();
    return dead.origin;
  }

  it('continues LLM-free with a clear error when the provider is unreachable', async () => {
    const origin = await deadOrigin();
    const { summary, events, specsRun } = await run({ llm: plannerOnly(localOllama(origin)) });

    expect(summary.status).toBe('completed');
    expect(summary.tests).toMatchObject({ total: 3, passed: 3 });
    expect(specsRun.every((slug) => !LLM_SLUGS.includes(slug))).toBe(true);
    expect(summary.llm?.status).toBe('unavailable');
    expect(summary.llm?.message).toContain(`Ollama (local) (${origin}) cannot be used`);
    const skipped = events.find(
      (event) => event.type === 'phase' && event.phase === 'planning' && event.status === 'skipped',
    );
    expect(skipped).toMatchObject({ llm: { status: 'unavailable' } });
    expect(
      events.some(
        (event) =>
          event.type === 'log' &&
          event.level === 'error' &&
          event.message.includes('continuing without the LLM'),
      ),
    ).toBe(true);
    expect(phases(events)).not.toContain('generating:started');
  });

  it('ends the run when the front end declines the LLM-free fallback', async () => {
    const origin = await deadOrigin();
    const asked: string[] = [];
    const { summary } = await run({
      llm: plannerOnly(localOllama(origin)),
      prompts: {
        confirmLlmFallback: (text) => {
          asked.push(text);
          return Promise.resolve(false);
        },
      },
    });
    expect(asked).toHaveLength(1);
    expect(summary.status).toBe('failed');
    expect(summary.error).toContain('cannot be used');
  });

  it('records a mixed local/cloud run and flags the cloud badge without contacting the cloud', async () => {
    routeOllama(server, {});
    const cloudCalls: string[] = [];
    const cloudTransport: GateHttpClient = {
      request: (req) => {
        cloudCalls.push(String(req.url));
        return Promise.reject(new Error('unexpected cloud request'));
      },
      stream: (req) => {
        cloudCalls.push(String(req.url));
        return Promise.reject(new Error('unexpected cloud request'));
      },
    };
    const ollama = localOllama(server.origin);
    const llm = testLlmStage({
      profiles: [ollama, CLOUD_ANTHROPIC],
      roles: {
        planner: { profileId: 'ollama', model: MODEL },
        analyzer: { profileId: 'anthropic', model: 'claude-haiku-4-5' },
      },
      consents: new SessionConsents(['https://api.anthropic.com']),
      keys: {
        anthropic: { key: SEEDED_KEY, origin: 'https://api.anthropic.com:443', source: 'env' },
      },
      transport: (endpoint) =>
        endpoint.locality === 'cloud' ? cloudTransport : createProviderHttpClient(endpoint),
    });
    const { summary, events, runId } = await run({ llm });

    const planning = events.find(
      (event) => event.type === 'phase' && event.phase === 'planning' && event.status === 'started',
    );
    expect(planning).toMatchObject({
      llm: {
        status: 'ready',
        cloudModel: true,
        roles: [
          { role: 'planner', profileId: 'ollama', locality: 'local', cloud: false },
          { role: 'analyzer', profileId: 'anthropic', locality: 'cloud', cloud: true },
        ],
      },
    });
    expect(summary.llm).toMatchObject({ status: 'ready', cloudModel: true });
    expect(new Set(aiRows(runId).map((row) => row.profileId))).toEqual(new Set(['ollama']));
    expect(cloudCalls).toEqual([]);
    // The analyzer's key joined the redactor and never reached the database.
    const stored = JSON.stringify([
      db.db.select().from(runEvents).where(eq(runEvents.runId, runId)).all(),
      aiRows(runId),
    ]);
    expect(stored).not.toContain(SEEDED_KEY);
  });

  it('refuses a cloud role without consent before any request and keeps the local planner', async () => {
    routeOllama(server, {});
    const cloudCalls: string[] = [];
    const llm = testLlmStage({
      profiles: [localOllama(server.origin), CLOUD_ANTHROPIC],
      roles: {
        planner: { profileId: 'ollama', model: MODEL },
        analyzer: { profileId: 'anthropic', model: 'claude-haiku-4-5' },
      },
      transport: (endpoint) => {
        if (endpoint.locality !== 'cloud') return createProviderHttpClient(endpoint);
        return {
          request: (req) => {
            cloudCalls.push(String(req.url));
            return Promise.reject(new Error('unexpected cloud request'));
          },
          stream: (req) => {
            cloudCalls.push(String(req.url));
            return Promise.reject(new Error('unexpected cloud request'));
          },
        };
      },
    });
    expect(llm.missingConsents()).toEqual(['https://api.anthropic.com:443']);
    const { summary, events } = await run({ llm });
    expect(summary.llm).toMatchObject({ status: 'ready', cloudModel: true });
    expect(cloudCalls).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.type === 'log' &&
          event.message.includes('consent is required for https://api.anthropic.com:443'),
      ),
    ).toBe(true);
  });
});

describe('LLM pipeline: redaction', () => {
  it('never sends a seeded secret or key to the provider and never emits it as llm_token', async () => {
    // The generated text echoes the secret and the key, split across frames.
    const leaky = specJson({
      slug: 'leaky-title',
      title: `Shows ${SEEDED_SECRET} and ${SEEDED_KEY}`,
      path: '/',
    });
    const cut = leaky.indexOf(SEEDED_SECRET) + 6;
    routeOllama(server, {
      generate: [
        streamOf([
          contentFrame('{"specs":['),
          contentFrame(leaky.slice(0, cut)),
          contentFrame(leaky.slice(cut)),
          contentFrame(']}'),
          doneFrame(),
        ]),
      ],
    });
    const custom: ProviderProfile = {
      ...localOllama(server.origin),
      id: 'custom-gateway',
      label: 'Gateway',
      kind: 'custom',
      builtIn: false,
    };
    const origin = normaliseOrigin(server.origin);
    const llm = testLlmStage({
      profiles: [custom],
      roles: { planner: { profileId: custom.id, model: MODEL }, analyzer: null },
      keys: { [custom.id]: { key: SEEDED_KEY, origin, source: 'keyring' } },
    });
    const { summary, events, runId } = await run({
      llm,
      stages: (stages) => ({
        ...stages,
        discover: async (input) => ({
          ...(await stages.discover(input)),
          routes: ['/', '/about', `/files/${SEEDED_SECRET}`],
        }),
      }),
    });
    expect(summary.llm?.status).toBe('ready');
    expect(summary.llm?.roles[0]).toMatchObject({ locality: 'user-trusted', cloud: false });

    const inference = server.requests.filter((request) => request.url.startsWith('/api/chat'));
    expect(inference.length).toBeGreaterThanOrEqual(3);
    for (const request of server.requests) {
      expect(request.body).not.toContain(SEEDED_SECRET);
      expect(request.body).not.toContain(SEEDED_KEY);
      // The key travels only in the auth header of requests to its own origin.
      expect(request.headers.authorization).toBe(`Bearer ${SEEDED_KEY}`);
    }
    const tokens = events.flatMap((event) => (event.type === 'llm_token' ? [event.token] : []));
    expect(tokens.join('')).toContain('[REDACTED');
    for (const token of tokens) {
      expect(token).not.toContain(SEEDED_SECRET);
      expect(token).not.toContain(SEEDED_KEY);
    }
    const stored = JSON.stringify([
      db.db.select().from(runEvents).where(eq(runEvents.runId, runId)).all(),
      aiRows(runId),
    ]);
    expect(stored).not.toContain(SEEDED_SECRET);
    expect(stored).not.toContain(SEEDED_KEY);
  });
});

describe('LLM pipeline: one call counter', () => {
  const retryScript = (): Parameters<typeof routeOllama>[1] => ({
    plan: [ndjsonDone('{"tests": [ not json'), ndjsonDone(PLAN_TEXT)],
    generate: [
      streamOf(batchFrames(SPECS).slice(0, 3), { after: 'disconnect' }),
      streamOf([...batchFrames(SPECS), doneFrame()]),
    ],
  });

  it('counts calibration and every retry, at most 6 calls, and calibration costs one analysis slot', async () => {
    const calibrator = testCalibrator();
    const stage = (): LlmStage =>
      testLlmStage({
        profiles: [localOllama(server.origin)],
        roles: { planner: { profileId: 'ollama', model: MODEL }, analyzer: null },
        calibrator,
      });

    routeOllama(server, retryScript());
    const first = await run({ llm: stage() });
    const firstKinds = inferenceKinds(server);
    expect(first.summary.llm?.calls).toEqual({ calibrate: 1, plan: 2, generate: 2 });
    expect(firstKinds).toHaveLength(5);
    expect(firstKinds.length).toBeLessThanOrEqual(6);
    expect(first.summary.llm?.analysisSlots).toBe(1);
    const planRows = aiRows(first.runId).filter((row) => row.purpose === 'plan');
    expect(planRows.map((row) => row.parseOk)).toEqual([false, true]);
    expect(planRows[1]?.retryOf).toBe(planRows[0]?.id);

    // Same run with a cached calibration: no calibration request, one more analysis slot.
    server.requests.length = 0;
    routeOllama(server, retryScript());
    const second = await run({ llm: stage() });
    expect(inferenceKinds(server)).toEqual(['plan', 'plan', 'generate', 'generate']);
    expect(second.summary.llm?.calls).toEqual({ plan: 2, generate: 2 });
    expect(second.summary.llm?.analysisSlots).toBe(2);
    // Ollama got its keep-alive warm-up instead, which is not counted.
    expect(server.requests.some((request) => request.body.includes('"messages":[]'))).toBe(true);
  });

  it('is LLM-free and unchanged without a planner role', async () => {
    const llm = testLlmStage({ profiles: [], roles: { planner: null, analyzer: null } });
    const { summary, events } = await run({ llm });
    expect(summary.llm).toMatchObject({ status: 'disabled', calls: {} });
    expect(summary.tests.total).toBe(3);
    expect(phases(events)).toContain('planning:skipped');
    expect(server.requests).toHaveLength(0);
  });
});
