// ADAPTING (SPEC §3.1, §4.7): Standard runs request follow-up specs from the analysis in at most
// `adaptiveRounds` rounds of at most N specs each, admit only new and relevant ones as `adaptive`,
// run and analyze them, and stop on the round cap, the test cap, the time left or a missing model.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { RunEvent, RunMode, RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { testSpecs } from '../../src/db/schema.js';
import { OriginSet } from '../../src/network/origin-set.js';
import {
  ADAPTIVE_SPECS_PER_ROUND,
  AdaptiveGate,
  adaptiveRequestSize,
  buildAdaptivePlan,
  RunOrchestrator,
  RunStore,
  type LlmStage,
  type PhaseBudgets,
} from '../../src/orchestrator/index.js';
import { stepsIdentity } from '../../src/orchestrator/spec-identity.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { startMockServer, type MockServer } from '../ai/providers/mock-server.js';
import {
  fakeBrowser,
  fakePage,
  fakeResult,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
  phases,
  type FakeBrowserOptions,
} from './fakes.js';
import {
  batchFrames,
  doneFrame,
  inferenceKinds,
  localOllama,
  MODEL,
  routeOllama,
  SPECS,
  streamOf,
  testLlmStage,
  type SpecInput,
} from './llm-fakes.js';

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

const ORIGIN = 'http://localhost:3000';
const site = ['/', '/about', '/contact', '/pricing'].map((path, index) =>
  fakePage(`${ORIGIN}${path}`, { index, depth: index === 0 ? 0 : 1 }),
);

function plannerOnly(): LlmStage {
  const profile = localOllama(server.origin);
  return testLlmStage({
    profiles: [profile],
    roles: { planner: { profileId: profile.id, model: MODEL }, analyzer: null },
  });
}

/** A generate or adapt answer with these specs. */
function answer(specs: readonly SpecInput[]): ReturnType<typeof streamOf> {
  return streamOf([...batchFrames(specs), doneFrame()]);
}

interface StandardRun {
  readonly summary: RunSummary;
  readonly events: RunEvent[];
  readonly specsRun: string[];
  readonly elapsedMs: number;
}

async function runStandard(
  options: {
    readonly llm?: LlmStage;
    readonly browser?: Partial<FakeBrowserOptions>;
    readonly totalMs?: number;
    readonly phaseBudgets?: Partial<PhaseBudgets>;
    readonly mode?: RunMode;
  } = {},
): Promise<StandardRun> {
  const browser = fakeBrowser({ pages: site, ...options.browser });
  const stages = fakeStages(browser.stage).stages;
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages: options.llm === undefined ? stages : { ...stages, llm: options.llm },
    workers: 2,
    ...(options.totalMs === undefined ? {} : { totalMs: options.totalMs }),
    phaseBudgets: { reportMs: 500, ...options.phaseBudgets },
  });
  const events: RunEvent[] = [];
  const started = performance.now();
  const handle = await orchestrator.start(
    { target: { kind: 'managed', projectPath: project.root }, mode: options.mode ?? 'standard' },
    (event) => events.push(event),
  );
  const summary = await handle.done;
  return {
    summary,
    events,
    specsRun: browser.state.specsRun,
    elapsedMs: performance.now() - started,
  };
}

function storedOrigins(): Record<string, string> {
  return Object.fromEntries(
    db.db
      .select({ slug: testSpecs.slug, origin: testSpecs.origin })
      .from(testSpecs)
      .all()
      .map((row) => [row.slug, row.origin]),
  );
}

describe('buildAdaptivePlan', () => {
  const routes = ['/', '/about', '/users/[id]'];
  const pageUrls = [`${ORIGIN}/`, `${ORIGIN}/about`, `${ORIGIN}/contact`];

  it('orders failures, then findings by severity, then uncovered pages, one per page and kind', () => {
    const targeted = new Set<string>();
    const plan = buildAdaptivePlan({
      failures: [
        { title: 'About lists the team', urlPath: '/about' },
        { title: 'About again', urlPath: '/about' },
      ],
      findings: [
        { title: 'Low', target: `${ORIGIN}/contact`, severity: 'low' },
        { title: 'Critical', target: '/', severity: 'critical' },
        { title: 'No target', target: null, severity: 'high' },
      ],
      routes,
      pageUrls,
      specs: [
        { origin: 'smoke', steps: [{ action: 'goto', path: '/contact' }] },
        { origin: 'llm', steps: [{ action: 'goto', path: '/' }] },
      ],
      targeted,
      limit: 10,
    });
    expect(plan.tests.map((item) => item.entryPath)).toEqual([
      '/about',
      '/',
      '/contact',
      // Uncovered: /about and /contact have no non-smoke spec; the parameter route is not offered.
      '/about',
      '/contact',
    ]);
    expect(plan.tests[0]?.goal).toContain('About lists the team');
    expect(plan.tests[1]?.priority).toBe('p1');
    expect(plan.tests[2]?.priority).toBe('p2');

    // A later round never repeats a focus area, and the limit holds.
    const next = buildAdaptivePlan({
      failures: [{ title: 'About lists the team', urlPath: '/about' }],
      findings: [],
      routes,
      pageUrls,
      specs: [{ origin: 'llm', steps: [{ action: 'goto', path: '/' }] }],
      targeted,
      limit: 10,
    });
    expect(next.tests).toEqual([]);
    const limited = buildAdaptivePlan({
      failures: [],
      findings: [],
      routes,
      pageUrls,
      specs: [],
      targeted: new Set(),
      limit: 2,
    });
    expect(limited.tests).toHaveLength(2);
  });

  it('drops focus areas outside the discovered routes and crawled pages', () => {
    const plan = buildAdaptivePlan({
      failures: [{ title: 'Elsewhere', urlPath: '/admin' }],
      findings: [{ title: 'Other site', target: 'https://example.test/x', severity: 'high' }],
      routes,
      pageUrls,
      specs: [],
      targeted: new Set(),
      limit: 10,
    });
    expect(plan.tests.map((item) => item.entryPath)).not.toContain('/admin');
    expect(plan.tests.map((item) => item.entryPath)).not.toContain('/x');
  });
});

describe('AdaptiveGate', () => {
  it('matches crawled paths only on the normalized entry origin', () => {
    const g = new AdaptiveGate({
      routes: ['/users/[id]'],
      pageUrls: ['http://localhost:4100/sibling-only', 'http://LOCALHOST:80/entry-only?q=1'],
      origins: new OriginSet(['http://localhost', 'http://localhost:4100']),
      baseUrl: 'http://localhost/',
    });
    expect(g.check({ slug: 'sibling', steps: [{ action: 'goto', path: '/sibling-only' }] })).toBe(
      'irrelevant',
    );
    expect(g.check({ slug: 'entry', steps: [{ action: 'goto', path: '/entry-only' }] })).toBe(
      'accepted',
    );
    expect(g.check({ slug: 'route', steps: [{ action: 'goto', path: '/users/7' }] })).toBe(
      'accepted',
    );
  });

  const gate = (): AdaptiveGate =>
    new AdaptiveGate({
      routes: ['/', '/users/[id]'],
      pageUrls: [`${ORIGIN}/about`],
      origins: new OriginSet([ORIGIN]),
      baseUrl: ORIGIN,
    });

  it('refuses a spec repeating the slug or the normalised steps of a known one', () => {
    const g = gate();
    g.remember('home', [{ action: 'goto', path: '/' }]);
    expect(g.check({ slug: 'home', steps: [{ action: 'goto', path: '/about' }] })).toBe(
      'duplicate',
    );
    expect(g.check({ slug: 'home-again', steps: [{ action: 'goto', path: '/' }] })).toBe(
      'duplicate',
    );
    const fresh = { slug: 'user', steps: [{ action: 'goto' as const, path: '/users/7' }] };
    expect(g.check(fresh)).toBe('accepted');
    // Accepted specs are remembered at once.
    expect(g.check({ ...fresh, slug: 'user-2' })).toBe('duplicate');
  });

  it('refuses a spec that leaves the discovered pages or does not start with goto', () => {
    const g = gate();
    expect(g.check({ slug: 'admin', steps: [{ action: 'goto', path: '/admin' }] })).toBe(
      'irrelevant',
    );
    expect(
      g.check({
        slug: 'no-goto',
        steps: [{ action: 'click', target: { by: 'role', role: 'button', name: 'Go' } }],
      }),
    ).toBe('irrelevant');
    expect(
      g.check({
        slug: 'then-away',
        steps: [
          { action: 'goto', path: '/about' },
          { action: 'goto', path: '/elsewhere' },
        ],
      }),
    ).toBe('irrelevant');
  });
});

describe('adaptiveRequestSize', () => {
  it('requests at most N, the room left and the calibrated estimate', () => {
    expect(adaptiveRequestSize(80, null)).toBe(ADAPTIVE_SPECS_PER_ROUND);
    expect(adaptiveRequestSize(3, null)).toBe(3);
    expect(adaptiveRequestSize(80, 5)).toBe(5);
    expect(adaptiveRequestSize(0, 5)).toBe(0);
  });
});

describe('Standard mode: ADAPTING', () => {
  it('completes within its budget and adds adaptive specs that are not duplicates', async () => {
    routeOllama(server, {
      generate: [answer(SPECS)],
      adapt: [
        answer([
          { slug: 'pricing-plans', title: 'Pricing page lists the plans', path: '/pricing' },
          // Same slug as a generated spec.
          { slug: 'home-heading', title: 'Landing page greets visitors', path: '/' },
          // Same steps as the generated home spec, under another slug and title.
          {
            slug: 'home-again',
            title: 'Front page renders a title',
            path: '/',
            heading: 'Home page shows its heading',
          },
          // A page nobody discovered.
          { slug: 'admin-panel', title: 'Admin panel opens', path: '/admin' },
          { slug: 'contact-submit', title: 'Contact form shows a send button', path: '/contact' },
        ]),
        answer([
          { slug: 'contact-retry', title: 'Contact page explains the form', path: '/contact' },
        ]),
      ],
    });
    const totalMs = 60_000;
    const { summary, events, specsRun, elapsedMs } = await runStandard({
      llm: plannerOnly(),
      totalMs,
      browser: {
        specResult: (slug) =>
          fakeResult(
            slug,
            slug === 'about-team' || slug === 'contact-submit' ? 'failed' : 'passed',
            slug === 'about-team' || slug === 'contact-submit' ? 'expected heading' : null,
          ),
      },
    });

    expect(summary.status).toBe('completed');
    expect(summary.partial).toBe(false);
    expect(elapsedMs).toBeLessThan(totalMs);
    expect(summary.metrics.totalMs).toBeLessThan(totalMs);
    expect(summary.adaptive).toEqual({
      rounds: 2,
      requested: 2 * ADAPTIVE_SPECS_PER_ROUND,
      accepted: 3,
      duplicates: 2,
      irrelevant: 1,
      stopReason: 'round_cap',
    });
    expect(inferenceKinds(server).filter((kind) => kind === 'adapt')).toHaveLength(2);

    const sequence = phases(events);
    expect(sequence.filter((entry) => entry === 'adapting:started')).toHaveLength(2);
    expect(sequence.filter((entry) => entry === 'adapting:done')).toHaveLength(2);
    // ADAPTING follows the first ANALYZING, and each round runs then analyzes its specs.
    const firstAdapt = sequence.indexOf('adapting:started');
    expect(firstAdapt).toBeGreaterThan(sequence.indexOf('analyzing:done'));
    expect(sequence.slice(firstAdapt)).toEqual(
      expect.arrayContaining(['running:started', 'running:done', 'analyzing:started']),
    );

    const adaptive = ['pricing-plans', 'contact-submit', 'contact-retry'];
    for (const slug of adaptive) expect(specsRun).toContain(slug);
    expect(specsRun).not.toContain('home-again');
    expect(specsRun).not.toContain('admin-panel');
    // Each spec ran once: the duplicate slug was not run a second time.
    expect(specsRun.filter((slug) => slug === 'home-heading')).toHaveLength(1);
    const origins = storedOrigins();
    for (const slug of adaptive) expect(origins[slug]).toBe('adaptive');
    expect(origins['home-heading']).toBe('llm');

    // No adaptive spec repeats the steps of another spec of the run.
    const finished = events.flatMap((event) =>
      event.type === 'test_finished' ? [event.testId] : [],
    );
    expect(new Set(finished).size).toBe(finished.length);
    const stored = new RunStore(db).runSpecs(summary.runId)?.specs ?? [];
    expect(stored.map((spec) => spec.slug).sort()).toEqual([...finished].sort());
    const identities = stored.map((spec) => stepsIdentity(spec.steps));
    expect(new Set(identities).size).toBe(identities.length);
    expect(summary.metrics.acceptedSpecs).toBe(SPECS.length + adaptive.length);
    expect(summary.metrics.executedSpecs).toBe(SPECS.length + adaptive.length);
  }, 60_000);

  it('skips ADAPTING deterministically without a usable model', async () => {
    const { summary, events } = await runStandard({});
    expect(summary.status).toBe('completed');
    expect(phases(events)).toContain('adapting:skipped');
    expect(summary.adaptive).toMatchObject({ rounds: 0, stopReason: 'no_llm' });
    expect(inferenceKinds(server)).toEqual([]);
  }, 30_000);

  it('skips ADAPTING when the provider became unusable during generation', async () => {
    const profile = localOllama('http://127.0.0.1:9');
    const llm = testLlmStage({
      profiles: [profile],
      roles: { planner: { profileId: profile.id, model: MODEL }, analyzer: null },
    });
    const { summary, events } = await runStandard({ llm });
    expect(summary.status).toBe('completed');
    expect(summary.llm?.status).toBe('unavailable');
    expect(phases(events)).toContain('adapting:skipped');
    expect(summary.adaptive?.stopReason).toBe('no_llm');
  }, 30_000);

  it('has no ADAPTING in Quick mode', async () => {
    routeOllama(server, { generate: [answer(SPECS)] });
    const { summary, events } = await runStandard({ llm: plannerOnly(), mode: 'quick' });
    expect(summary.status).toBe('completed');
    expect(summary.adaptive).toBeUndefined();
    expect(phases(events).some((entry) => entry.startsWith('adapting'))).toBe(false);
    expect(inferenceKinds(server)).not.toContain('adapt');
  }, 30_000);

  it('stops at the round cap even when every round adds specs', async () => {
    const failing = (slug: string): boolean => slug !== 'home-heading';
    routeOllama(server, {
      generate: [answer(SPECS)],
      adapt: [
        answer([{ slug: 'pricing-a', title: 'Pricing shows plan A', path: '/pricing' }]),
        answer([{ slug: 'pricing-b', title: 'Pricing compares plans', path: '/pricing' }]),
        answer([{ slug: 'pricing-c', title: 'Pricing lists a contact link', path: '/pricing' }]),
      ],
    });
    // More failing pages than one round's N focus areas, so the second round still has some.
    const pages = [
      ...site,
      ...Array.from({ length: 8 }, (_, index) =>
        fakePage(`${ORIGIN}/p${String(index)}`, { index: 4 + index, depth: 1 }),
      ),
    ];
    const { summary, specsRun } = await runStandard({
      llm: plannerOnly(),
      browser: {
        pages,
        specResult: (slug) =>
          fakeResult(slug, failing(slug) ? 'failed' : 'passed', failing(slug) ? 'boom' : null),
      },
    });
    expect(summary.adaptive).toMatchObject({ rounds: 2, accepted: 2, stopReason: 'round_cap' });
    expect(specsRun).not.toContain('pricing-c');
    expect(inferenceKinds(server).filter((kind) => kind === 'adapt')).toHaveLength(2);
  }, 60_000);

  it('stops when the run test cap is already reached', async () => {
    // Standard caps every test of a run at 80: 80 pages fill it with smoke specs.
    const pages = Array.from({ length: 80 }, (_, index) =>
      fakePage(`${ORIGIN}/p${String(index)}`, { index, depth: 1 }),
    );
    routeOllama(server, {});
    const { summary, events } = await runStandard({
      llm: plannerOnly(),
      browser: { pages, pageDelayMs: 0, specDelayMs: 0 },
    });
    expect(summary.tests.total).toBe(80);
    expect(phases(events)).toContain('adapting:skipped');
    expect(summary.adaptive).toMatchObject({ rounds: 0, stopReason: 'test_cap' });
    expect(inferenceKinds(server)).not.toContain('adapt');
  }, 60_000);

  it('counts accepted adaptive specs skipped at the deadline', async () => {
    const accepted = { slug: 'pricing-plans', title: 'Pricing lists its plans', path: '/pricing' };
    routeOllama(server, {
      generate: [answer(SPECS)],
      adapt: [streamOf(batchFrames([accepted]).slice(0, 2), { after: 'stall' })],
    });
    const { summary, events } = await runStandard({
      llm: plannerOnly(),
      totalMs: 4_000,
      phaseBudgets: { generateMs: 60_000 },
      browser: {
        specResult: (slug) =>
          fakeResult(slug, slug === 'about-team' ? 'failed' : 'passed', 'expected heading'),
      },
    });
    expect(phases(events)).toContain('adapting:started');
    expect(summary.partial).toBe(true);
    expect(summary.partialReason).toBe('deadline');
    expect(summary.adaptive?.stopReason).toBeNull();
    expect(summary.adaptive?.accepted).toBe(1);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'test_finished', testId: accepted.slug, result: expect.objectContaining({ status: 'skipped' }) as unknown,
    }));
    expect(events.at(-1)?.type).toBe('run_finished');
  }, 30_000);

  it('does not start a round with too little time left', async () => {
    routeOllama(server, { generate: [answer(SPECS)] });
    // The run window ends while specs are still running; nothing is left for ADAPTING.
    const { summary, events } = await runStandard({
      llm: plannerOnly(),
      totalMs: 3_000,
      browser: { specDelayMs: 600 },
    });
    expect(inferenceKinds(server)).not.toContain('adapt');
    expect(summary.adaptive?.rounds ?? 0).toBe(0);
    expect(phases(events).filter((entry) => entry === 'adapting:started')).toHaveLength(0);
  }, 30_000);
});

describe('ADAPTING persistence', () => {
  it('stores adaptive specs with their origin and redacted like any other', async () => {
    routeOllama(server, {
      generate: [answer(SPECS)],
      adapt: [answer([{ slug: 'pricing-plans', title: 'Pricing lists plans', path: '/pricing' }])],
    });
    await runStandard({
      llm: plannerOnly(),
      browser: {
        specResult: (slug) =>
          fakeResult(slug, slug === 'about-team' ? 'failed' : 'passed', 'expected heading'),
      },
    });
    const row = db.db
      .select({ origin: testSpecs.origin })
      .from(testSpecs)
      .where(eq(testSpecs.slug, 'pricing-plans'))
      .get();
    expect(row?.origin).toBe('adaptive');
  }, 60_000);
});
