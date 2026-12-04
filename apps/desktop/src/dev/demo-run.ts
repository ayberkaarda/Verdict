/**
 * Development fixture: a recorded Phase 1 Quick run (managed launch of a web + api project, no
 * model) as a timed RunEvent stream. It drives the headless preview and the unit tests; it is
 * never part of the desktop build's runtime path (see `main.tsx`).
 */
import type {
  FindingSummary,
  HealthScore,
  RunEvent,
  RunSummary,
  RunTarget,
  TestPriority,
  TestResultSummary,
  WorkspaceTrustStatus,
} from '../engine/run-events';
import { type RunState, applyRunEvent, createRunState } from '../engine/run-state';
import type { RecentProject } from '../engine/run-store';

export interface TimedEvent {
  /** Run-relative time in ms. */
  atMs: number;
  event: RunEvent;
}

export const DEMO_PROJECT_PATH = 'D:\\work\\northwind-shop';
export const DEMO_RUN_ID = '42';
const WEB = 'http://localhost:5173';
const API = 'http://localhost:3001';

interface DemoPage {
  path: string;
  priority: TestPriority;
  durationMs: number;
  /** Seeded defect, if any. */
  defect?: 'page_error' | 'server_error' | 'not_found';
  /** Serious axe violations on this page. */
  axeSerious?: number;
}

const PAGES: readonly DemoPage[] = [
  { path: '/', priority: 'p0', durationMs: 1400 },
  { path: '/products', priority: 'p1', durationMs: 2100, axeSerious: 1 },
  { path: '/products/linen-overshirt', priority: 'p1', durationMs: 1800 },
  { path: '/cart', priority: 'p0', durationMs: 1600, axeSerious: 1 },
  { path: '/checkout', priority: 'p0', durationMs: 3400, defect: 'page_error' },
  { path: '/search', priority: 'p1', durationMs: 2600 },
  { path: '/account/orders', priority: 'p1', durationMs: 2900, defect: 'server_error' },
  { path: '/about', priority: 'p2', durationMs: 900 },
  { path: '/about/team', priority: 'p2', durationMs: 700, defect: 'not_found' },
  { path: '/blog', priority: 'p2', durationMs: 1200 },
  { path: '/blog/spring-collection', priority: 'p2', durationMs: 1300 },
  { path: '/help', priority: 'p2', durationMs: 1000 },
  { path: '/login', priority: 'p0', durationMs: 1500 },
  { path: '/register', priority: 'p1', durationMs: 1700 },
  { path: '/wishlist', priority: 'p1', durationMs: 1400 },
];

const WEIGHT: Record<TestPriority, number> = { p0: 1, p1: 0.6, p2: 0.3 };

export interface DemoVariant {
  /** Defects that are fixed in this variant. */
  fixed?: readonly DemoPage['defect'][];
  /** The api service fails to start: the run ends with a partial diagnostic report. */
  apiFails?: boolean;
  /** Wall-clock start, for the summary's timestamps. */
  startedAt?: number;
  /** The summary's display target; the demo project by default. */
  target?: RunTarget;
}

/** Score as SPEC §7 defines it, over what has finished so far (fixture only). */
function demoScore(
  finished: { priority: TestPriority; status: TestResultSummary['status'] }[],
  pages: number,
  pagesWithPageError: number,
  axeSerious: number,
): HealthScore {
  const executed = finished.filter((test) => test.status !== 'skipped');
  const total = executed.reduce((sum, test) => sum + WEIGHT[test.priority], 0);
  const good = executed
    .filter((test) => test.status === 'passed' || test.status === 'flaky')
    .reduce((sum, test) => sum + WEIGHT[test.priority], 0);
  const p0Failed = executed.some(
    (test) => test.priority === 'p0' && (test.status === 'failed' || test.status === 'timeout'),
  );
  const raw = total === 0 ? 0 : good / total;
  const functional = executed.length < 3 ? null : p0Failed ? Math.min(0.5, raw) : raw;
  const flaky = executed.filter((test) => test.status === 'flaky').length;
  const denominator = pages + executed.length;
  const stability = denominator === 0 ? null : 1 - (pagesWithPageError + flaky) / denominator;
  const a11y = pages === 0 ? null : 1 - Math.min(1, 0.05 * axeSerious);
  let overall: number | null = null;
  if (functional !== null) {
    const parts: [number, number | null][] = [
      [0.5, functional],
      [0.3, stability],
      [0.2, a11y],
    ];
    const present = parts.filter((part): part is [number, number] => part[1] !== null);
    const weight = present.reduce((sum, [w]) => sum + w, 0);
    overall = present.reduce((sum, [w, value]) => sum + w * value, 0) / weight;
  }
  return {
    overall,
    functional,
    stability,
    a11y,
    security: null,
    notes: functional !== null && p0Failed && raw > 0.5 ? ['Capped at 50: a p0 test failed'] : [],
  };
}

function summary(
  init: {
    startedAt: number;
    durationMs: number;
    partial: boolean;
    target?: RunTarget | undefined;
  },
  rest: Partial<RunSummary>,
): RunSummary {
  return {
    runId: DEMO_RUN_ID,
    status: 'completed',
    partial: init.partial,
    partialReason: null,
    mode: 'quick',
    target: init.target ?? DEMO_TARGET,
    startedAt: init.startedAt,
    finishedAt: init.startedAt + init.durationMs,
    pages: [],
    tests: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, timeout: 0 },
    score: null,
    diagnosis: [],
    error: null,
    ...rest,
  };
}

/** The recorded run as timed events, sorted by time. */
export function demoRunEvents(variant: DemoVariant = {}): TimedEvent[] {
  const fixed = new Set(variant.fixed ?? []);
  const startedAt = variant.startedAt ?? 0;
  const events: TimedEvent[] = [];
  const at = (atMs: number, event: RunEvent) => {
    events.push({ atMs, event });
  };

  at(0, { type: 'phase', phase: 'discovering', status: 'started', elapsedMs: 0 });
  at(600, { type: 'log', level: 'info', message: 'analysis cache hit · fingerprint 3f9a2c1e' });
  at(1500, {
    type: 'log',
    level: 'info',
    message: 'stack: Vite + React (web), Express (api) · pnpm workspace',
  });
  at(2300, { type: 'log', level: 'info', message: 'routes: 15 from React Router, 9 from Express' });
  at(4200, { type: 'phase', phase: 'discovering', status: 'done', elapsedMs: 4200 });
  at(4200, { type: 'phase', phase: 'starting_app', status: 'started', elapsedMs: 4200 });
  for (const phase of ['planning', 'generating', 'analyzing', 'scanning'] as const) {
    at(4250, { type: 'phase', phase, status: 'skipped', elapsedMs: 4250 });
  }
  at(4300, { type: 'log', level: 'info', message: 'no model configured · smoke tests only' });
  at(4400, { type: 'service_status', service: 'web', status: 'starting', url: WEB });
  at(4400, { type: 'service_status', service: 'api', status: 'starting', url: API });

  if (variant.apiFails === true) {
    at(11_800, {
      type: 'log',
      level: 'error',
      message: 'api: Error: listen EADDRINUSE: address already in use :::3001',
    });
    at(11_900, {
      type: 'service_status',
      service: 'api',
      status: 'failed',
      url: API,
      detail: 'port 3001 in use',
    });
    at(12_400, { type: 'service_status', service: 'web', status: 'up', url: WEB });
    at(12_500, { type: 'phase', phase: 'starting_app', status: 'done', elapsedMs: 12_500 });
    at(12_600, { type: 'phase', phase: 'reporting', status: 'started', elapsedMs: 12_600 });
    at(13_900, { type: 'phase', phase: 'reporting', status: 'done', elapsedMs: 13_900 });
    at(14_000, {
      type: 'run_finished',
      partial: true,
      summary: summary(
        { startedAt, durationMs: 14_000, partial: true, target: variant.target },
        {
          partialReason: 'startup',
          diagnosis: ['api did not start: port 3001 is already in use (EADDRINUSE)'],
        },
      ),
    });
    return events;
  }

  at(9800, { type: 'service_status', service: 'api', status: 'up', url: API });
  at(12_600, { type: 'service_status', service: 'web', status: 'up', url: WEB });
  at(12_700, { type: 'phase', phase: 'starting_app', status: 'done', elapsedMs: 12_700 });
  at(12_700, { type: 'phase', phase: 'crawling', status: 'started', elapsedMs: 12_700 });
  at(12_750, { type: 'phase', phase: 'running', status: 'started', elapsedMs: 12_750 });

  const finished: { priority: TestPriority; status: TestResultSummary['status'] }[] = [];
  const findings: { atMs: number; finding: FindingSummary }[] = [];
  const pages: RunSummary['pages'] = [];
  let pageErrors = 0;
  let axeSerious = 0;
  let lastEnd = 0;

  PAGES.forEach((page, index) => {
    const found = 13_000 + index * 2600;
    const defect = page.defect !== undefined && !fixed.has(page.defect) ? page.defect : undefined;
    const status = defect === 'not_found' ? 404 : 200;
    const errors = defect === 'page_error' ? 1 : 0;
    const url = `${WEB}${page.path}`;
    at(found, { type: 'page_discovered', url, status, errors });
    pages.push({ url, status, errors });
    if (errors > 0) {
      pageErrors += 1;
    }
    axeSerious += page.axeSerious ?? 0;

    const testId = `smoke-${String(index + 1)}`;
    const start = found + 250;
    at(start, { type: 'test_started', testId, title: `Smoke › ${page.path}` });
    const end = start + page.durationMs;
    lastEnd = Math.max(lastEnd, end);

    const result: TestResultSummary = {
      slug: `smoke${page.path.replace(/\W+/g, '-')}`,
      status: defect === undefined ? 'passed' : 'failed',
      priority: page.priority,
      durationMs: page.durationMs,
      failedStepIndex: defect === undefined ? null : 1,
      errorMessage: null,
    };
    const finding = (id: string, severity: FindingSummary['severity'], title: string) => {
      findings.push({ atMs: end + 200, finding: { id, severity, title, target: page.path } });
    };
    switch (defect) {
      case 'page_error':
        result.errorMessage =
          'expect_no_page_errors: Hydration failed because the server-rendered HTML did not match the client';
        finding('f-checkout', 'high', 'Checkout page throws during hydration');
        break;
      case 'server_error':
        result.errorMessage = 'expect_no_server_errors: GET /api/orders returned 500';
        finding('f-orders', 'high', 'GET /api/orders returns 500');
        break;
      case 'not_found':
        result.errorMessage = 'expect_document_status: 404, expected 2xx';
        finding('f-team', 'medium', 'Broken link to /about/team (404)');
        break;
      case undefined:
        break;
    }
    if (page.axeSerious !== undefined) {
      findings.push({
        atMs: found + 400,
        finding: {
          id: `f-axe-${String(index)}`,
          severity: 'medium',
          title:
            page.path === '/cart'
              ? 'Quantity buttons have no accessible name'
              : 'Product images have no alt text',
          target: page.path,
        },
      });
    }
    at(end, { type: 'test_finished', testId, result });
    finished.push({ priority: page.priority, status: result.status });
    at(end + 1, {
      type: 'score_updated',
      score: demoScore(finished, index + 1, pageErrors, axeSerious),
    });
  });

  for (const { atMs, finding } of findings) {
    at(atMs, { type: 'finding', finding });
  }

  const crawlDone = 13_000 + PAGES.length * 2600;
  at(crawlDone, {
    type: 'log',
    level: 'info',
    message: `crawl complete · ${String(PAGES.length)} pages, depth 2`,
  });
  at(crawlDone, { type: 'phase', phase: 'crawling', status: 'done', elapsedMs: crawlDone });
  const runDone = Math.max(lastEnd, crawlDone) + 300;
  at(runDone, { type: 'phase', phase: 'running', status: 'done', elapsedMs: runDone });
  at(runDone, { type: 'phase', phase: 'reporting', status: 'started', elapsedMs: runDone });
  at(runDone + 1800, {
    type: 'phase',
    phase: 'reporting',
    status: 'done',
    elapsedMs: runDone + 1800,
  });

  const count = (status: TestResultSummary['status']) =>
    finished.filter((test) => test.status === status).length;
  at(runDone + 1900, {
    type: 'run_finished',
    partial: false,
    summary: summary(
      { startedAt, durationMs: runDone + 1900, partial: false, target: variant.target },
      {
        pages,
        tests: {
          total: finished.length,
          passed: count('passed'),
          failed: count('failed'),
          flaky: count('flaky'),
          skipped: count('skipped'),
          timeout: count('timeout'),
        },
        score: demoScore(finished, PAGES.length, pageErrors, axeSerious),
      },
    ),
  });

  return events.sort((a, b) => a.atMs - b.atMs);
}

export const DEMO_TARGET: RunTarget = { kind: 'managed', projectPath: DEMO_PROJECT_PATH };

/** Replays the stream up to `untilMs` (all of it by default) into a run state. */
export function replayDemoRun(
  init: { runId: string; startedAt: number; target?: RunTarget },
  events: readonly TimedEvent[] = demoRunEvents({ startedAt: init.startedAt }),
  untilMs = Number.POSITIVE_INFINITY,
): RunState {
  let state = createRunState({
    runId: init.runId,
    mode: 'quick',
    target: init.target ?? DEMO_TARGET,
    startedAt: init.startedAt,
  });
  for (const { atMs, event } of events) {
    if (atMs > untilMs) {
      break;
    }
    state = applyRunEvent(state, event, atMs);
  }
  return state;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Seed History and recent projects for the preview, relative to `now`. */
export function demoSeed(now: number): { history: RunState[]; projects: RecentProject[] } {
  const replay = (runId: string, startedAt: number, variant: DemoVariant = {}) =>
    replayDemoRun({ runId, startedAt }, demoRunEvents({ ...variant, startedAt }));
  const run41 = replay('41', now - 3 * HOUR);
  const run40 = replay('40', now - DAY - 2 * HOUR, { fixed: ['page_error', 'server_error'] });
  const run39 = replay('39', now - DAY - 7 * HOUR, { fixed: ['page_error'] });
  const run38 = replay('38', now - 2 * DAY - 4 * HOUR, { apiFails: true });
  const run37 = replay('37', now - 3 * DAY - 1 * HOUR, {
    fixed: ['page_error', 'server_error', 'not_found'],
  });
  const history = [run41, run40, run39, run38, run37];
  const lastOf = (run: RunState): NonNullable<RecentProject['lastRun']> => ({
    runId: run.runId,
    at: run.startedAt,
    score: run.score?.overall ?? null,
    mode: run.mode,
  });
  return {
    history,
    projects: [
      {
        path: DEMO_PROJECT_PATH,
        name: 'northwind-shop',
        trusted: true,
        lastRun: lastOf(run41),
      },
      {
        path: 'D:\\work\\pocket-ledger',
        name: 'pocket-ledger',
        trusted: true,
        lastRun: { runId: 'p-12', at: now - DAY, score: 0.91, mode: 'quick' },
      },
      { path: 'D:\\work\\atlas-admin', name: 'atlas-admin', trusted: false },
      {
        path: 'D:\\sites\\fieldnotes-blog',
        name: 'fieldnotes-blog',
        trusted: true,
        lastRun: { runId: 'b-7', at: now - 3 * DAY, score: 0.77, mode: 'quick' },
      },
      {
        path: 'D:\\work\\relay-chat',
        name: 'relay-chat',
        trusted: true,
        lastRun: { runId: 'r-3', at: now - 8 * DAY, score: 0.58, mode: 'quick' },
      },
    ],
  };
}

/** Trust answers of the preview: atlas-admin is the untrusted folder, with its launch plan. */
export function demoTrustStatus(path: string, trusted: ReadonlySet<string>): WorkspaceTrustStatus {
  return {
    canonicalPath: path,
    state: trusted.has(path) ? 'trusted' : 'untrusted',
    scriptsHash: 'sha256:6f1d0c',
    lockfileHash: 'sha256:a83b77',
    scriptsChanged: false,
    lockfileChanged: false,
    scripts: [
      { package: '', name: 'dev', body: 'turbo run dev', markers: [] },
      { package: 'packages/db', name: 'postinstall', body: 'prisma generate', markers: [] },
      { package: 'apps/web', name: 'dev', body: 'vite', markers: [] },
      { package: 'apps/api', name: 'start:dev', body: 'tsx watch src/server.ts', markers: [] },
    ],
    launchPlan: {
      services: [
        { name: 'web', cwd: 'apps/web', command: 'pnpm --filter web dev' },
        { name: 'api', cwd: 'apps/api', command: 'pnpm --filter api start:dev' },
      ],
    },
  };
}
