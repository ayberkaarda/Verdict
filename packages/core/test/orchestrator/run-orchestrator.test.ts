import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { RunEvent, RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { pages, runEvents, runs, testResults } from '../../src/db/schema.js';
import type { BrowserPoolOptions } from '../../src/browser/index.js';
import {
  CANCEL_BUDGET_MS,
  RunOrchestrator,
  RunRefusedError,
} from '../../src/orchestrator/index.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import {
  collect,
  demoPlan,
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
  it('walks DISCOVERING → STARTING_APP → CRAWLING → RUNNING → ANALYZING → REPORTING → DONE', async () => {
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
    expect(sequence.slice(-5)).toEqual([
      'running:done',
      // Nothing failed: there is nothing to analyze.
      'analyzing:skipped',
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
    // Accepted and executed count generated specs only (SPEC §3.5); this run is LLM-free.
    expect(metrics).toMatchObject({ acceptedSpecs: 0, executedSpecs: 0, workers: 2, cacheHits: 1 });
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
    expect(summary.tests.total).toBe(
      db.db.select().from(testResults).where(eq(testResults.runId, summary.runId)).all().length,
    );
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

describe('RunOrchestrator: score and partial reasons', () => {
  it('recomputes the score for a page whose axe scan failed after the test cap', async () => {
    await trusted();
    const many = Array.from({ length: 26 }, (_, index) =>
      fakePage(`http://localhost:3000/p-${String(index)}`, { index }),
    );
    // The last page arrives after every test has finished, has no test (cap of 25) and its axe
    // scan failed, but its page error still lowers stability.
    many[25] = fakePage('http://localhost:3000/p-25', {
      index: 25,
      pageErrors: [{ t: 1, message: 'boom', stack: null }],
      axe: {
        status: 'failed',
        scanSucceeded: false,
        violations: [],
        byImpact: { minor: 0, moderate: 0, serious: 0, critical: 0 },
      },
    });
    const browser = fakeBrowser({ pages: many, pageDelayMs: 20, specDelayMs: 1 });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages, workers: 4 });
    const { events, listener } = collect();
    const summary = await (
      await orchestrator.start({ target: { kind: 'managed', projectPath: project.root } }, listener)
    ).done;
    expect(summary.tests.total).toBe(25);
    expect(summary.score?.stability).toBeLessThan(1);
    const last = events.filter((event) => event.type === 'score_updated').at(-1);
    expect(last).toMatchObject({ score: { stability: summary.score?.stability } });
  });

  it('marks a run partial when the crawl stops at its budget or fails', async () => {
    await trusted();
    const slow = Array.from({ length: 20 }, (_, index) =>
      fakePage(`http://localhost:3000/s-${String(index)}`, { index }),
    );
    const budgeted = fakeBrowser({ pages: slow, pageDelayMs: 50, specDelayMs: 1 });
    const cut = await (
      await new RunOrchestrator({
        db,
        dataDir: data.dir,
        stages: fakeStages(budgeted.stage).stages,
        phaseBudgets: { crawlMs: 300 },
      }).start({ target: { kind: 'managed', projectPath: project.root } })
    ).done;
    expect(cut).toMatchObject({
      status: 'completed',
      partial: true,
      partialReason: 'crawl_budget',
    });
    expect(cut.diagnosis.join(' ')).toMatch(/crawl stopped at its .* budget/);

    const failing = fakeBrowser({ pages: site });
    const broken = {
      ...failing.stage,
      crawl: () => Promise.reject(new Error('browser crashed')),
    };
    const { stages } = fakeStages(broken);
    const crashed = await (
      await new RunOrchestrator({ db, dataDir: data.dir, stages }).start({
        target: { kind: 'managed', projectPath: project.root },
      })
    ).done;
    expect(crashed).toMatchObject({
      status: 'completed',
      partial: true,
      partialReason: 'crawl_failed',
    });
    expect(crashed.diagnosis.join(' ')).toMatch(/crawl failed: browser crashed/);
    const row = db.db.select().from(runs).where(eq(runs.id, crashed.runId)).get();
    expect(row?.partial).toBe(true);
  });

  it('marks a run partial when accepted tests are skipped at the run budget', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site, specDelayMs: 2_000 });
    const { stages } = fakeStages(browser.stage);
    const summary = await (
      await new RunOrchestrator({
        db,
        dataDir: data.dir,
        stages,
        workers: 1,
        phaseBudgets: { runMs: 400 },
      }).start({ target: { kind: 'managed', projectPath: project.root } })
    ).done;
    expect(summary.tests.skipped).toBeGreaterThan(0);
    expect(summary.partial).toBe(true);
    expect(summary.partialReason).toBe('run_budget');
    expect(summary.diagnosis.join(' ')).toMatch(/run budget/);
  });
});

describe('RunOrchestrator: per-service startup', () => {
  it('crawls the ready HTML service when a backend is still starting at the cutoff', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site });
    const { stages } = fakeStages(browser.stage);
    const twoServices = {
      ...stages,
      createApp: (input: Parameters<typeof stages.createApp>[0]) => ({
        launch: () => {
          input.onStatus({ service: 'web', status: 'starting' });
          input.onStatus({ service: 'api', status: 'starting' });
          input.onStatus({ service: 'web', status: 'up', url: 'http://localhost:3000' });
          return new Promise<never>(() => undefined);
        },
        teardown: () => Promise.resolve({ survivors: [], busyPorts: [], unverifiable: 0 }),
        services: () => [
          {
            name: 'web',
            status: 'up' as const,
            origin: 'http://localhost:3000',
            servesHtml: true,
            error: undefined,
            stderrTail: [],
          },
          {
            name: 'api',
            status: 'starting' as const,
            origin: undefined,
            servesHtml: false,
            error: undefined,
            stderrTail: ['compiling...', 'still waiting for the database'],
          },
        ],
      }),
    };
    const plan = {
      ...demoPlan,
      kind: 'multi' as const,
      services: [
        ...demoPlan.services,
        {
          name: 'api',
          cwd: 'api',
          command: { pm: 'pnpm' as const, verb: 'run' as const, script: 'dev' },
          expectedPort: 4000,
          healthPath: '/',
          servesHtml: false,
        },
      ],
    };
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages: {
        ...twoServices,
        discover: async (input) => ({ ...(await stages.discover(input)), launchPlan: plan }),
      },
      phaseBudgets: { startMs: 300 },
    });
    const { events, listener } = collect();
    const summary = await (
      await orchestrator.start({ target: { kind: 'managed', projectPath: project.root } }, listener)
    ).done;
    expect(phases(events)).toContain('crawling:started');
    expect(summary.pages.length).toBe(site.length);
    expect(summary.partial).toBe(true);
    const api = summary.services.find((service) => service.name === 'api');
    expect(api?.stderrTail).toEqual(['compiling...', 'still waiting for the database']);
    expect(summary.diagnosis.join(' ')).toMatch(/api: .*did not become ready/);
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

  it('gives teardown what is left of the cancel budget as its deadline', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site, hangCrawl: true });
    const { stages, state } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      listener,
    );
    while (!events.some((event) => event.type === 'page_discovered')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    handle.cancel();
    await handle.done;
    const [timeoutMs] = state.teardownTimeouts;
    expect(timeoutMs).toBeGreaterThan(0);
    expect(timeoutMs).toBeLessThanOrEqual(CANCEL_BUDGET_MS);
  });

  it('gives teardown at most the time left before the run deadline', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site });
    const { stages, state } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages, totalMs: 20_000 });
    await (
      await orchestrator.start({ target: { kind: 'managed', projectPath: project.root } })
    ).done;
    const [timeoutMs] = state.teardownTimeouts;
    expect(timeoutMs).toBeGreaterThan(0);
    expect(timeoutMs).toBeLessThan(20_000);
  });

  it('ends as cancelled when the cancel arrives while the report waits for teardown', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site });
    const { stages } = fakeStages(browser.stage, { teardownMs: 500 });
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    let accepted: boolean | undefined;
    let handle: Awaited<ReturnType<typeof orchestrator.start>> | undefined = undefined;
    handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      (event) => {
        if (event.type === 'phase' && event.phase === 'reporting' && event.status === 'started') {
          setTimeout(() => {
            if (handle !== undefined) accepted = orchestrator.cancel(handle.runId);
          }, 50);
        }
      },
    );
    const summary = await handle.done;
    expect(accepted).toBe(true);
    expect(summary).toMatchObject({ status: 'cancelled', partialReason: 'cancelled' });
    const row = db.db.select().from(runs).where(eq(runs.id, handle.runId)).get();
    expect(row).toMatchObject({ status: 'cancelled' });
  });

  it('reports by the global deadline even when teardown stalls', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site });
    const { stages } = fakeStages(browser.stage, { teardownMs: 60_000 });
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages,
      totalMs: 1_500,
      phaseBudgets: { reportMs: 500 },
    });
    const started = Date.now();
    const summary = await (
      await orchestrator.start({ target: { kind: 'managed', projectPath: project.root } })
    ).done;
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(summary.partial).toBe(true);
    expect(summary.diagnosis.join(' ')).toMatch(/teardown did not finish/);
  });

  it('waits for a slow teardown after cancel before it reports the run finished', async () => {
    await trusted();
    const browser = fakeBrowser({ pages: site, hangCrawl: true });
    let tornDown = false;
    const { stages } = fakeStages(browser.stage, { teardownMs: 2_500 });
    const tracked = {
      ...stages,
      createApp: (input: Parameters<typeof stages.createApp>[0]) => {
        const app = stages.createApp(input);
        return {
          ...app,
          launch: (signal: AbortSignal) => app.launch(signal),
          teardown: async () => {
            const report = await app.teardown();
            tornDown = true;
            return report;
          },
        };
      },
    };
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages: tracked });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      (event) => {
        if (event.type === 'run_finished') expect(tornDown).toBe(true);
        listener(event);
      },
    );
    while (!events.some((event) => event.type === 'page_discovered')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    handle.cancel();
    const summary = await handle.done;
    expect(summary.status).toBe('cancelled');
    expect(tornDown).toBe(true);
    expect(summary.diagnosis.join(' ')).not.toMatch(/teardown did not finish/);
  }, 10_000);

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

describe('RunOrchestrator: structural values', () => {
  it('never redacts discriminators or enum values that equal a secret', async () => {
    // `.env` values that equal protocol words must not break the event stream.
    writeFileSync(
      join(project.root, '.env'),
      ['STATUS=completed', 'PHASE=discovering', 'KIND=page_discovered', ''].join('\n'),
    );
    await trusted();
    const browser = fakeBrowser({
      pages: [fakePage('http://localhost:3000/', { title: 'state completed' })],
    });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      listener,
    );
    const summary = await handle.done;
    expect(summary.status).toBe('completed');
    expect(events.at(-1)?.type).toBe('run_finished');
    expect(phases(events)).toContain('discovering:started');
    expect(events.some((event) => event.type === 'page_discovered')).toBe(true);
    const row = db.db.select().from(runs).where(eq(runs.id, handle.runId)).get();
    expect(row).toMatchObject({ status: 'completed', phase: 'done' });
    // Content-bearing strings are still redacted.
    const log = events.find(
      (event) => event.type === 'log' && event.message.includes('[REDACTED:'),
    );
    expect(JSON.stringify(events)).not.toMatch(/"message":"[^"]*discovering[^"]*"/);
    expect(log ?? events.find((event) => event.type === 'phase')).toBeDefined();
  });
});

describe('RunOrchestrator: attach target redaction', () => {
  it('persists and reports the attach target without query, fragment or credentials', async () => {
    const browser = fakeBrowser({ pages: [fakePage('http://localhost:3000/app')] });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const url = `http://localhost:3000/app?token=${SEEDED_SECRET}&session=opaque-session-id#frag-${SEEDED_SECRET}`;
    const { events, listener } = collect();
    const handle = await orchestrator.start({ target: { kind: 'attach', url } }, listener);
    const summary = await handle.done;
    expect(summary.target).toEqual({ kind: 'attach', url: 'http://localhost:3000/app' });
    const row = db.db.select().from(runs).where(eq(runs.id, handle.runId)).get();
    expect(JSON.parse(row?.targetJson ?? '{}')).toEqual({
      kind: 'attach',
      url: 'http://localhost:3000/app',
    });
    for (const text of [
      JSON.stringify(row),
      JSON.stringify(events),
      JSON.stringify(storedEvents(handle.runId)),
    ]) {
      expect(text).not.toContain(SEEDED_SECRET);
      expect(text).not.toContain('opaque-session-id');
    }
  });
});

describe('RunOrchestrator: workspace package secrets', () => {
  it('masks a secret from a workspace package .env in events and stored events', async () => {
    const packageSecret = 'pkg-local-Secret-Value-71d0c3e5';
    writeFileSync(
      join(project.root, 'package.json'),
      JSON.stringify({
        name: 'demo',
        private: true,
        workspaces: ['packages/*'],
        scripts: { dev: 'node server.js' },
      }),
    );
    writeFileSync(join(project.root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    mkdirSync(join(project.root, 'packages', 'api'), { recursive: true });
    writeFileSync(
      join(project.root, 'packages', 'api', 'package.json'),
      JSON.stringify({ name: 'api', scripts: { dev: 'node index.js' } }),
    );
    writeFileSync(join(project.root, 'packages', 'api', '.env'), `API_KEY=${packageSecret}\n`);
    await trusted();
    const browser = fakeBrowser({
      pages: [
        fakePage('http://localhost:3000/', {
          title: `Hello ${packageSecret}`,
          pageErrors: [{ t: 1, message: `boom ${packageSecret}`, stack: null }],
        }),
      ],
      specResult: (slug) => fakeResult(slug, 'failed', `failed with ${packageSecret}`),
    });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root }, trustWorkspace: true },
      listener,
    );
    await handle.done;
    expect(JSON.stringify(events)).toContain('[REDACTED:');
    expect(JSON.stringify(events)).not.toContain(packageSecret);
    expect(JSON.stringify(storedEvents(handle.runId))).not.toContain(packageSecret);
    expect(JSON.stringify(db.db.select().from(testResults).all())).not.toContain(packageSecret);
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

  it('pins a loopback attach host name to its verified address for the browser', async () => {
    const browser = fakeBrowser({ pages: [fakePage('http://app.localhost:3000/')] });
    const pools: BrowserPoolOptions[] = [];
    const lookups: string[] = [];
    const { stages } = fakeStages({
      ...browser.stage,
      createBrowserPool: (options) => {
        pools.push(options);
        return browser.stage.createBrowserPool(options);
      },
    });
    // The second answer is a DNS change after the check: the browser must never see it.
    const answers = [['127.0.0.1'], ['203.0.113.7']];
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages: {
        ...stages,
        resolveHost: (host) => {
          lookups.push(host);
          return Promise.resolve(answers.shift() ?? []);
        },
      },
    });
    const summary = await (
      await orchestrator.start({ target: { kind: 'attach', url: 'http://app.localhost:3000/' } })
    ).done;
    expect(summary.status).toBe('completed');
    expect(summary.partial).toBe(false);
    expect(lookups).toEqual(['app.localhost']);
    expect(pools[0]?.hostPins).toEqual({ 'app.localhost': '127.0.0.1' });
  });

  it('refuses to crawl a loopback host name that resolves to a non-loopback address', async () => {
    const browser = fakeBrowser({ pages: [fakePage('http://app.localhost:3000/')] });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages: { ...stages, resolveHost: () => Promise.resolve(['127.0.0.1', '203.0.113.7']) },
    });
    const { events, listener } = collect();
    const summary = await (
      await orchestrator.start(
        { target: { kind: 'attach', url: 'http://app.localhost:3000/' } },
        listener,
      )
    ).done;
    expect(summary).toMatchObject({ partial: true, partialReason: 'startup' });
    expect(summary.diagnosis.join(' ')).toMatch(/non-loopback address/);
    expect(phases(events)).not.toContain('crawling:started');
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
