import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { RunEvent, RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { pages, runEvents, runs, testResults } from '../../src/db/schema.js';
import { RunOrchestrator, RunRefusedError } from '../../src/orchestrator/index.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import {
  collect,
  fakeBrowser,
  fakePage,
  fakeResult,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
  phases,
  SEEDED_SECRET,
} from './fakes.js';

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(() => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
});

afterEach(() => {
  db.close();
  project.cleanup();
  data.cleanup();
});

const site = [
  fakePage('http://localhost:3000/'),
  fakePage('http://localhost:3000/about', { index: 1, depth: 1 }),
  fakePage('http://localhost:3000/contact', { index: 2, depth: 1 }),
];

async function trusted(): Promise<void> {
  await new WorkspaceTrustStore(db).grant(project.root);
}

function storedEvents(runId: string): RunEvent[] {
  return db.db
    .select()
    .from(runEvents)
    .where(eq(runEvents.runId, runId))
    .orderBy(runEvents.id)
    .all()
    .map((row) => JSON.parse(row.payloadJson) as RunEvent);
}

describe('RunOrchestrator: state machine', () => {
  it('walks DISCOVERING → STARTING_APP → CRAWLING → RUNNING → REPORTING → DONE', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site });
    const { stages, state } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages, workers: 2 });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      listener,
    );
    const summary = await handle.done;

    expect(summary.status).toBe('completed');
    expect(summary.partial).toBe(false);
    expect(summary.pages.map((page) => page.url)).toEqual(site.map((page) => page.url));
    expect(summary.tests).toMatchObject({ total: 3, passed: 3 });
    expect(summary.score?.overall).toBe(1);
    expect(summary.origins).toEqual(['http://localhost:3000']);

    const sequence = phases(events);
    expect(sequence.slice(0, 5)).toEqual([
      'discovering:started',
      'discovering:done',
      'starting_app:started',
      'starting_app:done',
      'crawling:started',
    ]);
    // Smoke specs start while the crawler is still discovering pages.
    expect(sequence.indexOf('running:started')).toBeLessThan(sequence.indexOf('crawling:done'));
    expect(sequence.slice(-4)).toEqual([
      'running:done',
      'reporting:started',
      'reporting:done',
      'done:done',
    ]);
    expect(events.at(-1)?.type).toBe('run_finished');
    expect(events.some((event) => event.type === 'score_updated')).toBe(true);

    // Owned processes and the browser are torn down; everything is persisted.
    expect(state.teardowns).toBe(1);
    expect(browser.state.poolClosed).toBe(true);
    const row = db.db.select().from(runs).where(eq(runs.id, handle.runId)).get();
    expect(row).toMatchObject({ status: 'completed', phase: 'done', partial: false });
    const metrics = JSON.parse(row?.metricsJson ?? '{}') as RunSummary['metrics'];
    expect(metrics).toMatchObject({ acceptedSpecs: 3, executedSpecs: 3, workers: 2, cacheHits: 1 });
    expect(metrics.firstDiagnosticMs).not.toBeNull();
    expect(metrics.firstDiagnosticMs ?? Infinity).toBeLessThan(30_000);
    expect(metrics.phaseMs.crawling).toBeTypeOf('number');
    expect(storedEvents(handle.runId)).toEqual(events);
    expect(db.db.select().from(pages).where(eq(pages.runId, handle.runId)).all()).toHaveLength(3);
    expect(
      db.db.select().from(testResults).where(eq(testResults.runId, handle.runId)).all(),
    ).toHaveLength(3);
  });

  it('scores failed smoke tests and keeps running the others', async () => {
    await trusted();
    const browser = fakeBrowser({
      pages: site,
      specResult: (slug) =>
        slug.includes('about')
          ? fakeResult(slug, 'failed', 'HTTP 500 on /api')
          : fakeResult(slug, 'passed'),
    });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages, workers: 1 });
    const summary = await (
      await orchestrator.start({ target: { kind: 'managed', projectPath: project.root } })
    ).done;
    expect(summary.tests).toMatchObject({ total: 3, passed: 2, failed: 1 });
    expect(summary.score?.functional).toBeLessThan(1);
  });
});

describe('RunOrchestrator: budgets and partial reports', () => {
  it('produces a partial report with what was gathered when the deadline expires', async () => {
    await trusted();
    const slowSite = Array.from({ length: 30 }, (_, index) =>
      fakePage(`http://localhost:3000/page-${String(index)}`, { index }),
    );
    const browser = fakeBrowser({ pages: slowSite, pageDelayMs: 100, specDelayMs: 400 });
    const { stages, state } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages,
      workers: 1,
      totalMs: 1_200,
      phaseBudgets: { reportMs: 200 },
    });
    const started = Date.now();
    const summary = await (
      await orchestrator.start({ target: { kind: 'managed', projectPath: project.root } })
    ).done;

    expect(Date.now() - started).toBeLessThan(3_000);
    expect(summary.status).toBe('completed');
    expect(summary.partial).toBe(true);
    expect(summary.partialReason).toBe('deadline');
    expect(summary.pages.length).toBeGreaterThan(0);
    expect(summary.pages.length).toBeLessThan(slowSite.length);
    // Accepted specs that could not run are recorded as skipped, not lost.
    expect(summary.tests.skipped).toBeGreaterThan(0);
    expect(summary.tests.total).toBe(summary.metrics.acceptedSpecs);
    expect(state.teardowns).toBe(1);
  });

  it('ends with a startup diagnostic report when the app does not start', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site });
    const { stages } = fakeStages(browser.stage, {
      services: [
        {
          name: 'web',
          status: 'failed',
          origin: undefined,
          servesHtml: true,
          error: 'exited with code 1 before it was ready',
          stderrTail: ['Error: listen EADDRINUSE: address already in use :::3000'],
        },
      ],
    });
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { events, listener } = collect();
    const summary = await (
      await orchestrator.start({ target: { kind: 'managed', projectPath: project.root } }, listener)
    ).done;

    expect(summary).toMatchObject({ status: 'completed', partial: true, partialReason: 'startup' });
    expect(summary.diagnosis.join('\n')).toMatch(/web: exited with code 1.*port is already in use/);
    expect(summary.services[0]?.stderrTail[0]).toMatch(/EADDRINUSE/);
    expect(phases(events)).not.toContain('crawling:started');
    expect(browser.state.specsRun).toEqual([]);
  });

  it('stops waiting for startup at its sub-budget instead of the global deadline', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site });
    const { stages, state } = fakeStages(browser.stage, { hangLaunch: true });
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages,
      phaseBudgets: { startMs: 300 },
    });
    const started = Date.now();
    const summary = await (
      await orchestrator.start({ target: { kind: 'managed', projectPath: project.root } })
    ).done;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(summary.partialReason).toBe('startup');
    expect(summary.diagnosis.join(' ')).toMatch(/startup did not finish within/);
    expect(summary.services[0]).toMatchObject({ name: 'web', status: 'starting' });
    expect(state.teardowns).toBe(1);
  });
});

describe('RunOrchestrator: cancel', () => {
  it('stops within 2 s even when a stage ignores the signal, and tears down owned processes', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site, hangCrawl: true, specDelayMs: 10_000 });
    const { stages, state } = fakeStages(browser.stage, { teardownMs: 300 });
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages, workers: 2 });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      listener,
    );
    while (!events.some((event) => event.type === 'test_started')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cancelledAt = Date.now();
    handle.cancel();
    const summary = await handle.done;

    expect(Date.now() - cancelledAt).toBeLessThan(2_000);
    expect(summary).toMatchObject({
      status: 'cancelled',
      partial: true,
      partialReason: 'cancelled',
    });
    expect(state.teardowns).toBe(1);
    expect(phases(events).at(-1)).toBe('cancelled:done');
    expect(orchestrator.cancel(handle.runId)).toBe(false);
    const row = db.db.select().from(runs).where(eq(runs.id, handle.runId)).get();
    expect(row).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
  });

  it('never tears anything down in attach mode', async () => {
    const browser = fakeBrowser({ pages: site, hangCrawl: true });
    const { stages, state } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'attach', url: 'http://localhost:3000/' } },
      listener,
    );
    while (!events.some((event) => event.type === 'page_discovered')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    handle.cancel();
    const summary = await handle.done;
    expect(summary.status).toBe('cancelled');
    expect(state.launched).toBe(false);
    expect(state.teardowns).toBe(0);
  });
});

describe('RunOrchestrator: redaction', () => {
  it('never persists or emits a seeded secret', async () => {
    await trusted();
    const leaky = [
      fakePage(`http://localhost:3000/?token=${SEEDED_SECRET}`, {
        title: `Welcome ${SEEDED_SECRET}`,
        pageErrors: [{ t: 1, message: `boom ${SEEDED_SECRET}`, stack: null }],
      }),
    ];
    const browser = fakeBrowser({
      pages: leaky,
      specResult: (slug) => fakeResult(slug, 'failed', `request failed with ${SEEDED_SECRET}`),
    });
    const { stages } = fakeStages(browser.stage, {
      services: [
        {
          name: 'web',
          status: 'up',
          origin: 'http://localhost:3000',
          servesHtml: true,
          error: undefined,
          stderrTail: [],
        },
        {
          name: 'api',
          status: 'failed',
          origin: undefined,
          servesHtml: false,
          error: `crashed: password=${SEEDED_SECRET}`,
          stderrTail: [`Error: invalid key ${SEEDED_SECRET}`],
        },
      ],
    });
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      listener,
    );
    const summary = await handle.done;

    expect(summary.tests.failed).toBe(1);
    const emitted = JSON.stringify(events);
    expect(emitted).toContain('page_discovered');
    expect(emitted).not.toContain(SEEDED_SECRET);
    const persisted = db.db.select().from(runEvents).where(eq(runEvents.runId, handle.runId)).all();
    expect(persisted.length).toBeGreaterThan(5);
    expect(JSON.stringify(persisted)).not.toContain(SEEDED_SECRET);
    expect(JSON.stringify(db.db.select().from(pages).all())).not.toContain(SEEDED_SECRET);
    expect(JSON.stringify(db.db.select().from(testResults).all())).not.toContain(SEEDED_SECRET);
    expect(JSON.stringify(db.db.select().from(runs).all())).not.toContain(SEEDED_SECRET);
  });
});

describe('RunOrchestrator: trust and attach rules', () => {
  it('refuses a managed launch of an untrusted folder and starts nothing', async () => {
    const browser = fakeBrowser({ pages: site });
    const { stages, state } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    await expect(
      orchestrator.start({ target: { kind: 'managed', projectPath: project.root } }),
    ).rejects.toMatchObject({ name: 'RunRefusedError', code: 'workspace_untrusted' });
    expect(state.launched).toBe(false);
    expect(db.db.select().from(runs).all()).toHaveLength(0);
  });

  it('attaches to the same untrusted folder and analyses it read-only', async () => {
    const browser = fakeBrowser({ pages: site });
    const { stages, state } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { events, listener } = collect();
    const summary = await (
      await orchestrator.start(
        { target: { kind: 'attach', url: 'http://127.0.0.1:3000/', projectPath: project.root } },
        listener,
      )
    ).done;
    expect(summary.status).toBe('completed');
    expect(state.launched).toBe(false);
    expect(phases(events)).toContain('discovering:done');
    expect(phases(events)).toContain('starting_app:skipped');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'service_status', service: 'app', status: 'reused' }),
    );
    expect(await new WorkspaceTrustStore(db).isTrusted(project.root)).toBe(false);
  });

  it('records trust when the run is started with trustWorkspace', async () => {
    const browser = fakeBrowser({ pages: site });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const summary = await (
      await orchestrator.start({
        target: { kind: 'managed', projectPath: project.root },
        trustWorkspace: true,
      })
    ).done;
    expect(summary.status).toBe('completed');
    expect((await new WorkspaceTrustStore(db).inspect(project.root)).state).toBe('trusted');
  });

  it('refuses a non-loopback attach URL without the explicit setting and per-run confirmation', async () => {
    const browser = fakeBrowser({ pages: [fakePage('http://example.test:8080/')] });
    const { stages } = fakeStages(browser.stage);
    const target = { kind: 'attach', url: 'http://example.test:8080/' } as const;

    const plain = new RunOrchestrator({ db, dataDir: data.dir, stages });
    await expect(plain.start({ target })).rejects.toMatchObject({ code: 'non_loopback_refused' });
    await expect(plain.start({ target, allowNonLoopback: true })).rejects.toBeInstanceOf(
      RunRefusedError,
    );

    const confirming = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages,
      prompts: { confirmNonLoopback: () => Promise.resolve(true) },
    });
    await expect(confirming.start({ target })).rejects.toMatchObject({
      code: 'non_loopback_refused',
    });
    const summary = await (await confirming.start({ target, allowNonLoopback: true })).done;
    expect(summary.status).toBe('completed');
    expect(summary.origins).toEqual(['http://example.test:8080']);
  });

  it('accepts loopback forms and rejects unusable attach URLs', async () => {
    const browser = fakeBrowser({ pages: [] });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    for (const url of [
      'http://[::1]:3000/',
      'http://app.localhost:3000/',
      'http://0.0.0.0:5173/',
    ]) {
      const summary = await (await orchestrator.start({ target: { kind: 'attach', url } })).done;
      expect(summary.status).toBe('completed');
    }
    await expect(
      orchestrator.start({ target: { kind: 'attach', url: 'file:///etc/passwd' } }),
    ).rejects.toMatchObject({ code: 'invalid_target' });
    await expect(
      orchestrator.start({ target: { kind: 'attach', url: 'http://user:pw@localhost:3000/' } }),
    ).rejects.toMatchObject({ code: 'invalid_target' });
  });

  it('reports an unreachable attached app as a startup diagnosis', async () => {
    const browser = fakeBrowser({ pages: site });
    const { stages } = fakeStages(browser.stage);
    const unreachable = {
      ...stages,
      checkReachable: () => Promise.resolve({ ok: false, error: 'ECONNREFUSED' }),
    };
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages: unreachable });
    const summary = await (
      await orchestrator.start({ target: { kind: 'attach', url: 'http://localhost:3999/' } })
    ).done;
    expect(summary).toMatchObject({ status: 'completed', partial: true, partialReason: 'startup' });
    expect(summary.diagnosis[0]).toMatch(/not reachable: ECONNREFUSED/);
  });
});
