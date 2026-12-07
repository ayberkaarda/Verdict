/**
 * Development fixture: a recorded Quick run (managed launch of a web + api project) as a timed
 * RunEvent stream, without a model (Phase 1) or with a local planner that plans after the first
 * crawled pages and streams generated specs into the runner (Phase 2). It drives the headless preview and the unit tests; it is
 * never part of the desktop build's runtime path (see `main.tsx`).
 */
import type {
  FindingSummary,
  HealthScore,
  OpenApiChecklistEntry,
  RunEvent,
  RunLlmInfo,
  RunMode,
  RunSummary,
  RunTarget,
  TestPriority,
  TestResultSummary,
  WorkspaceTrustStatus,
} from '../engine/run-events';
import { type RunState, applyRunEvent, createRunState } from '../engine/run-state';
import type { RecentProject } from '../engine/run-store';
import {
  type DemoScanner,
  QUICK_SCANNER,
  demoScanFindings,
  demoScannerSummary,
  securityEvent,
} from './demo-security';
import {
  DEMO_REUSED_ADMIN,
  type DemoProbeKind,
  demoAdminRequest,
  demoAsksAdmin,
  demoProbeFindings,
  demoProbeSummary,
  probeEvent,
} from './demo-probes';
import {
  type DemoScoreInput,
  demoScorePage,
  demoSecurityInput,
  recordedDemoScore,
} from './demo-scores';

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

export interface DemoVariant {
  /** Defects that are fixed in this variant. */
  fixed?: readonly DemoPage['defect'][];
  /** The api service fails to start: the run ends with a partial diagnostic report. */
  apiFails?: boolean;
  /** Wall-clock start, for the summary's timestamps. */
  startedAt?: number;
  /** The summary's display target; the demo project by default. */
  target?: RunTarget;
  /** A planner model is configured: Plan and Generate run, generated specs join the smoke tests. */
  planner?: boolean;
  /** The run's mode (the stream itself is the Quick run). */
  mode?: RunMode;
  /** Outcome overrides for generated specs, by title. */
  outcomes?: Readonly<Record<string, 'passed' | 'failed' | 'flaky'>>;
  /**
   * Standard or Deep behaviour: ANALYZING runs, then adaptive rounds (two, or skipped without a
   * planner), before the report.
   */
  adaptive?: boolean;
  /** The api service is reused and its OpenAPI document asks for an operation approval. */
  openapi?: boolean;
  /** Kept pages are compared with their baselines: /checkout changed, /account/orders resized. */
  visual?: boolean;
  /**
   * Standard or Deep: SCANNING runs before the report (SAST, response headers, verification,
   * dependency audit) and the score gains its security sub-score.
   */
  scanner?: DemoScanner | undefined;
  /**
   * Deep with a scanner: PROBING runs after SCANNING and the run records a probe summary. Absent
   * means a Deep run recorded before probes existed.
   */
  probes?: DemoProbeKind | undefined;
}

/** The demo's visual findings, owned by pages (SPEC §9.5). */
export const DEMO_VISUAL_FINDINGS: readonly FindingSummary[] = [
  {
    id: 'f-visual-checkout',
    source: 'visual',
    category: 'visual',
    severity: 'low',
    confidence: 1,
    title: 'Visual change on /checkout (3.4 % of pixels)',
    target: '/checkout',
    resultId: null,
    patchStatus: 'none',
  },
  {
    id: 'f-visual-orders',
    source: 'visual',
    category: 'visual',
    severity: 'medium',
    confidence: 1,
    title: 'Visual change on /account/orders (100.0 % of pixels)',
    target: '/account/orders',
    resultId: null,
    patchStatus: 'none',
  },
];

interface GeneratedSpec {
  title: string;
  priority: TestPriority;
  durationMs: number;
  /** Fails with this message (0-based failing step in `failedStep`). */
  error?: string;
  failedStep?: number;
  /** Failed once, passed on the retry (SPEC §9.1). */
  flaky?: string;
  /** A locator was healed; the kept spec waits for approval (SPEC §9.2). */
  heal?: true;
}

/** Titles of the generated specs the regression-memory fixture refers to. */
export const DEMO_SPEC = {
  guestOrder: 'Checkout › place order as guest',
  quantity: 'Cart › update quantity',
  proceed: 'Cart › proceed to checkout',
  emptySearch: 'Search › empty results message',
} as const;

/** Specs the demo planner streams, in arrival order. */
const GENERATED: readonly GeneratedSpec[] = [
  { title: 'Cart › add item to cart', priority: 'p0', durationMs: 2400 },
  { title: 'Product › open product detail', priority: 'p0', durationMs: 1800 },
  {
    title: DEMO_SPEC.guestOrder,
    priority: 'p0',
    durationMs: 8400,
    error: 'expect_url: timed out after 5000 ms waiting for /order/confirmed',
    failedStep: 8,
    heal: true,
  },
  { title: DEMO_SPEC.emptySearch, priority: 'p2', durationMs: 1300 },
  { title: 'Auth › sign in with email', priority: 'p0', durationMs: 3200 },
  { title: 'Account › order history list', priority: 'p1', durationMs: 2000 },
  {
    title: DEMO_SPEC.quantity,
    priority: 'p1',
    durationMs: 3100,
    flaky: 'expect_text: quantity stayed 1 after 2000 ms',
  },
  { title: DEMO_SPEC.proceed, priority: 'p1', durationMs: 2600, heal: true },
];

/** The result id the demo stores for a test of a run. */
export function demoResultId(runId: string, testId: string): string {
  return `r${runId}-${testId}`;
}

/** Gives a demo event its run: findings name their result by the run's result id. */
export function bindDemoEvent(event: RunEvent, runId: string): RunEvent {
  const bind = (finding: FindingSummary): FindingSummary =>
    typeof finding.resultId === 'string'
      ? { ...finding, resultId: demoResultId(runId, finding.resultId) }
      : finding;
  if (event.type === 'finding') {
    return { ...event, finding: bind(event.finding) };
  }
  if (event.type === 'run_finished') {
    const listed = event.summary.findings;
    return {
      ...event,
      summary: {
        ...event.summary,
        runId,
        ...(listed === undefined ? {} : { findings: listed.map(bind) }),
      },
    };
  }
  return event;
}

/** Plan after this many crawled pages (SPEC §4.7 overlaps planning with the crawl). */
const PLAN_AFTER_PAGES = 5;

/**
 * The scorer's input over what has finished so far; the score itself is the engine's, recorded
 * in `demo-scores.json` (this fixture never computes one).
 */
function demoScoreInput(
  finished: readonly { priority: TestPriority; status: TestResultSummary['status'] }[],
  pages: readonly { errors: number; axe: number }[],
  /** Standard and Deep: the scanner's part, `{ completed: false }` until the scan completes. */
  security?: DemoScoreInput['security'],
): DemoScoreInput {
  return {
    tests: finished.map(({ priority, status }) => ({ priority, status })),
    pages: pages.map((page, index) => demoScorePage(index, page.errors > 0, page.axe)),
    ...(security === undefined ? {} : { security }),
  };
}

function summary(
  init: {
    startedAt: number;
    durationMs: number;
    partial: boolean;
    target?: RunTarget | undefined;
    mode?: RunMode | undefined;
  },
  rest: Partial<RunSummary>,
): RunSummary {
  return {
    runId: DEMO_RUN_ID,
    status: 'completed',
    partial: init.partial,
    partialReason: null,
    mode: init.mode ?? 'quick',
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
/** The demo's model roles: a local planner and a cloud analyzer (the Cloud model badge). */
const DEMO_LLM: RunLlmInfo = {
  status: 'ready',
  roles: [
    {
      role: 'planner',
      profileId: 'ollama',
      profileLabel: 'Ollama (local)',
      model: 'qwen2.5-coder:7b',
      locality: 'local',
      cloud: false,
    },
    {
      role: 'analyzer',
      profileId: 'anthropic',
      profileLabel: 'Anthropic',
      model: 'claude-sonnet-4-5',
      locality: 'cloud',
      cloud: true,
    },
  ],
  cloudModel: true,
  message: null,
  calls: { calibrate: 1 },
  analysisSlots: 3,
};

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
  const planner = variant.planner === true;
  const adaptive = variant.adaptive === true;
  const scanner = variant.mode === 'quick' ? undefined : variant.scanner;
  const probes = variant.mode === 'deep' && scanner !== undefined ? variant.probes : undefined;
  // Until SCANNING completes, a Standard or Deep score has security n/a (four weights).
  const pending = scanner === undefined ? undefined : demoSecurityInput([], false);
  const skipped = (
    planner
      ? (['analyzing', 'scanning'] as const)
      : (['planning', 'generating', 'analyzing', 'scanning'] as const)
  ).filter(
    (phase) =>
      !(adaptive && phase === 'analyzing') && !(scanner !== undefined && phase === 'scanning'),
  );
  for (const phase of skipped) {
    at(4250, { type: 'phase', phase, status: 'skipped', elapsedMs: 4250 });
  }
  at(4300, {
    type: 'log',
    level: 'info',
    message: planner
      ? 'planner: Ollama · qwen2.5-coder:14b · warm-up sent · 41 tok/s cached'
      : 'no model configured · smoke tests only',
  });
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
        {
          startedAt,
          durationMs: 14_000,
          partial: true,
          target: variant.target,
          mode: variant.mode,
        },
        {
          partialReason: 'startup',
          diagnosis: ['api did not start: port 3001 is already in use (EADDRINUSE)'],
        },
      ),
    });
    return events;
  }

  at(9800, {
    type: 'service_status',
    service: 'api',
    status: variant.openapi === true ? 'reused' : 'up',
    url: API,
  });
  if (variant.openapi === true) {
    at(19_600, {
      type: 'log',
      level: 'info',
      message: `OpenAPI document found at ${API}/openapi.json with ${String(DEMO_OPENAPI_CHECKLIST.length)} operation(s)`,
    });
    at(19_700, {
      type: 'log',
      level: 'warn',
      message: `the OpenAPI operations of ${API} need approval before any is called (${String(DEMO_OPENAPI_CHECKLIST.filter((entry) => entry.ineligible === null).length)} testable GET operation(s))`,
      openapiApproval: { origin: API, checklist: [...DEMO_OPENAPI_CHECKLIST] },
    });
  }
  if (probes !== undefined && demoAsksAdmin(probes)) {
    // A service already running on its port: reused, so the run asks before probing it.
    at(10_400, {
      type: 'service_status',
      service: 'admin',
      status: 'reused',
      url: DEMO_REUSED_ADMIN,
    });
  }
  at(12_600, { type: 'service_status', service: 'web', status: 'up', url: WEB });
  at(12_700, { type: 'phase', phase: 'starting_app', status: 'done', elapsedMs: 12_700 });
  at(12_700, { type: 'phase', phase: 'crawling', status: 'started', elapsedMs: 12_700 });
  at(12_750, { type: 'phase', phase: 'running', status: 'started', elapsedMs: 12_750 });

  const finished: {
    priority: TestPriority;
    status: TestResultSummary['status'];
    endMs: number;
  }[] = [];
  const findings: { atMs: number; finding: FindingSummary }[] = [];
  const pages: RunSummary['pages'] = [];
  const pageStats: { foundMs: number; errors: number; axe: number }[] = [];
  let lastEnd = 0;

  PAGES.forEach((page, index) => {
    const found = 13_000 + index * 2600;
    const defect = page.defect !== undefined && !fixed.has(page.defect) ? page.defect : undefined;
    const status = defect === 'not_found' ? 404 : 200;
    const errors = defect === 'page_error' ? 1 : 0;
    const url = `${WEB}${page.path}`;
    at(found, { type: 'page_discovered', url, status, errors });
    pages.push({ url, status, errors });
    pageStats.push({ foundMs: found, errors, axe: page.axeSerious ?? 0 });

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
    const finding = (
      id: string,
      severity: FindingSummary['severity'],
      title: string,
      source: NonNullable<FindingSummary['source']>,
      location: string,
    ) => {
      findings.push({
        atMs: end + 200,
        finding: { id, severity, title, target: page.path, source, resultId: testId, location },
      });
    };
    switch (defect) {
      case 'page_error':
        result.errorMessage =
          'expect_no_page_errors: Hydration failed because the server-rendered HTML did not match the client';
        result.failedStepIndex = 2;
        finding(
          'f-checkout',
          'high',
          'Checkout page throws during hydration',
          'catalog',
          'apps/web/src/pages/Checkout.tsx:58:9',
        );
        break;
      case 'server_error':
        result.errorMessage = 'expect_no_server_errors: GET /api/orders returned 500';
        result.failedStepIndex = 4;
        finding('f-orders', 'high', 'GET /api/orders returns 500', 'llm', 'unknown');
        break;
      case 'not_found':
        result.errorMessage = 'expect_document_status: 404, expected 2xx';
        finding('f-team', 'medium', 'Broken link to /about/team (404)', 'llm', 'unknown');
        break;
      case undefined:
        break;
    }
    if (page.axeSerious !== undefined) {
      findings.push({
        atMs: found + 400,
        finding: {
          id: `f-axe-${String(index)}`,
          source: 'scanner',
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
    finished.push({ priority: page.priority, status: result.status, endMs: end });
  });

  if (planner) {
    const planAt = 13_000 + PLAN_AFTER_PAGES * 2600;
    const planDone = planAt + 9000;
    at(planAt, {
      type: 'log',
      level: 'info',
      message: `plan requested after ${String(PLAN_AFTER_PAGES)} pages`,
    });
    at(planAt, {
      type: 'phase',
      phase: 'planning',
      status: 'started',
      elapsedMs: planAt,
      llm: DEMO_LLM,
    });
    at(planDone, {
      type: 'log',
      level: 'info',
      message: `plan: ${String(GENERATED.length)} tests (4 p0 · 1 p1 · 1 p2)`,
    });
    at(planDone, { type: 'phase', phase: 'planning', status: 'done', elapsedMs: planDone });
    at(planDone, { type: 'phase', phase: 'generating', status: 'started', elapsedMs: planDone });
    at(planDone + 400, {
      type: 'log',
      level: 'info',
      message: 'generate: streaming specs · each one runs as soon as it validates',
    });
    let accepted = planDone;
    GENERATED.forEach((spec, index) => {
      accepted = planDone + 2200 + index * 2500;
      const testId = `gen-${String(index + 1)}`;
      at(accepted, { type: 'test_started', testId, title: spec.title });
      const end = accepted + spec.durationMs;
      lastEnd = Math.max(lastEnd, end);
      const natural =
        spec.error !== undefined ? 'failed' : spec.flaky !== undefined ? 'flaky' : 'passed';
      const status = variant.outcomes?.[spec.title] ?? natural;
      // Overridden outcomes are older runs, from before the button label changed: no heal.
      const healed = spec.heal === true && variant.outcomes?.[spec.title] === undefined;
      const result: TestResultSummary = {
        slug: spec.title.toLowerCase().replace(/\W+/g, '-'),
        status,
        priority: spec.priority,
        durationMs: spec.durationMs,
        failedStepIndex: status === 'failed' ? (spec.failedStep ?? 2) : null,
        errorMessage:
          status === 'failed'
            ? (spec.error ?? 'expect_visible: no results message after 5000 ms')
            : null,
      };
      if (status === 'flaky') {
        result.attempts = 2;
      }
      if (status === 'failed' && spec.error !== undefined) {
        result.attempts = 2;
      }
      if (healed) {
        result.heal = 'pending';
        if (status === 'passed') {
          result.note = 'passed with heal (pending approval)';
        }
      }
      at(end, { type: 'test_finished', testId, result });
      finished.push({ priority: spec.priority, status, endMs: end });
      if (status === 'flaky') {
        findings.push({
          atMs: end + 100,
          finding: {
            id: `f-flaky-${testId}`,
            source: 'runner',
            severity: 'low',
            title: `Flaky test: ${spec.title}`,
            target: null,
            resultId: testId,
            location: 'unknown',
          },
        });
      }
      if (status === 'failed' && spec.title === DEMO_SPEC.guestOrder) {
        findings.push({
          atMs: end + 2400,
          finding: {
            id: `f-guest-${testId}`,
            source: 'llm',
            severity: 'high',
            title: 'POST /api/orders returns 500 for guest checkout',
            target: '/checkout',
            resultId: testId,
            location: 'apps/api/src/orders/totals.ts:42:31',
          },
        });
      }
    });
    const generateDone = accepted + 300;
    at(generateDone, {
      type: 'phase',
      phase: 'generating',
      status: 'done',
      elapsedMs: generateDone,
    });
  }

  // The provisional score after every finished test, over the pages crawled by then.
  const byEnd = [...finished].sort((a, b) => a.endMs - b.endMs);
  byEnd.forEach((test, index) => {
    const seen = pageStats.filter((page) => page.foundMs <= test.endMs);
    const score = recordedDemoScore(
      demoScoreInput(byEnd.slice(0, index + 1), seen, pending),
      false,
    );
    // Only recorded engine scores are replayed; an unrecorded provisional step is left out.
    if (score !== null) {
      at(test.endMs + 1, { type: 'score_updated', score });
    }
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
  const checkedAt = adaptive ? adaptiveRounds(at, finished, runDone, planner) : runDone;
  const probeStatus = probes === undefined ? undefined : demoProbeSummary(probes).status;
  const scanScore = (): HealthScore | null =>
    recordedDemoScore(
      demoScoreInput(
        finished,
        pageStats,
        scanner === undefined
          ? undefined
          : demoSecurityInput(demoScanFindings(scanner), scanner.incomplete !== true),
      ),
      true,
    );
  const finalScore = (): HealthScore | null =>
    probes === undefined || scanner === undefined
      ? scanScore()
      : recordedDemoScore(
          demoScoreInput(
            finished,
            pageStats,
            demoSecurityInput(
              [...demoScanFindings(scanner), ...demoProbeFindings(probes)],
              scanner.incomplete !== true,
              probeStatus,
            ),
          ),
          true,
        );
  const visual = variant.visual === true;
  if (visual) {
    at(checkedAt + 1200, {
      type: 'log',
      level: 'info',
      message: 'visual regression: 4 kept page(s) compared, 1 new baseline(s), 2 changed',
    });
    for (const finding of DEMO_VISUAL_FINDINGS) {
      at(checkedAt + 1200, { type: 'finding', finding });
      findings.push({ atMs: checkedAt + 1200, finding });
    }
  }
  const scannedFrom = visual ? checkedAt + 1300 : checkedAt;
  const scannedAt =
    scanner === undefined ? scannedFrom : scan(at, findings, scannedFrom, scanner, scanScore);
  const reportAt =
    probes === undefined ? scannedAt : probe(at, findings, scannedAt, probes, finalScore);
  const stopped = probes === 'deadline';
  at(reportAt, { type: 'phase', phase: 'reporting', status: 'started', elapsedMs: reportAt });
  at(reportAt + 1800, {
    type: 'phase',
    phase: 'reporting',
    status: 'done',
    elapsedMs: reportAt + 1800,
  });

  const count = (status: TestResultSummary['status']) =>
    finished.filter((test) => test.status === status).length;
  at(reportAt + 1900, {
    type: 'run_finished',
    partial: stopped,
    summary: summary(
      {
        startedAt,
        durationMs: reportAt + 1900,
        partial: stopped,
        target: variant.target,
        mode: variant.mode,
      },
      {
        ...(stopped ? { partialReason: 'deadline' as const } : {}),
        pages,
        tests: {
          total: finished.length,
          passed: count('passed'),
          failed: count('failed'),
          flaky: count('flaky'),
          skipped: count('skipped'),
          timeout: count('timeout'),
        },
        score: finalScore(),
        findings: findings.map((entry) => entry.finding),
        scanner:
          scanner === undefined
            ? QUICK_SCANNER
            : probes === undefined
              ? demoScannerSummary(scanner)
              : { ...demoScannerSummary(scanner), probes: demoProbeSummary(probes) },
        ...(visual
          ? { visual: { checked: 4, baselinesCreated: 1, changed: 2, notCaptured: 0 } }
          : {}),
        ...(adaptive
          ? {
              adaptive: planner
                ? {
                    rounds: 2,
                    requested: 16,
                    accepted: 9,
                    duplicates: 1,
                    irrelevant: 1,
                    stopReason: 'round_cap' as const,
                  }
                : {
                    rounds: 0,
                    requested: 0,
                    accepted: 0,
                    duplicates: 0,
                    irrelevant: 0,
                    stopReason: 'no_llm' as const,
                  },
            }
          : {}),
      },
    ),
  });

  return events.sort((a, b) => a.atMs - b.atMs);
}

/** The checklist the demo's reused api asks about (SPEC §9.4). */
const op = (
  path: string,
  operationId: string,
  options: { method?: string; params?: boolean; ineligible?: string } = {},
): OpenApiChecklistEntry => {
  const method = options.method ?? 'GET';
  const ineligible = method === 'GET' ? (options.ineligible ?? null) : 'not_get';
  const hasParameters = options.params ?? path.includes('{');
  return {
    key: `${method} ${path}`,
    method,
    path,
    operationId,
    hasParameters,
    defaultChecked: ineligible === null && !hasParameters,
    ineligible,
  };
};

export const DEMO_OPENAPI_CHECKLIST: readonly OpenApiChecklistEntry[] = [
  op('/health', 'getHealth'),
  op('/api/categories', 'listCategories'),
  op('/api/cart', 'getCart'),
  op('/api/stores', 'listStores'),
  op('/api/products', 'listProducts', { params: true }),
  op('/api/products/{sku}', 'getProduct'),
  op('/api/products/{sku}/reviews', 'listProductReviews'),
  op('/api/orders/{orderId}', 'getOrder'),
  op('/api/shipping/quote', 'quoteShipping', { params: true }),
  op('/api/search', 'searchProducts', { params: true }),
  op('/api/users/{userId}/invoices', 'listUserInvoices', {
    ineligible: 'parameter_without_value',
  }),
  op('/api/cart/items', 'addCartItem', { method: 'POST' }),
  op('/api/cart/items/{sku}', 'updateCartItem', { method: 'PUT' }),
  op('/api/cart/items/{sku}', 'removeCartItem', { method: 'DELETE' }),
  op('/api/orders', 'placeOrder', { method: 'POST' }),
  op('/api/auth/login', 'signIn', { method: 'POST' }),
];

/** Specs the demo planner proposes in the adaptive rounds, with their outcome. */
const ADAPTIVE_SPECS: readonly (readonly {
  title: string;
  priority: TestPriority;
  durationMs: number;
  error?: string;
}[])[] = [
  [
    { title: 'Checkout › guest order with saved address', priority: 'p0', durationMs: 4200 },
    {
      title: 'Checkout › promo code rejected',
      priority: 'p1',
      durationMs: 3100,
      error: 'expect_text: no "Code not valid" message after 5000 ms',
    },
    { title: 'Orders › empty order history', priority: 'p1', durationMs: 2300 },
    { title: 'Team › anchor link scrolls', priority: 'p2', durationMs: 1500 },
    { title: 'Cart › remove last item', priority: 'p1', durationMs: 2600 },
    { title: 'Search › filters by category', priority: 'p2', durationMs: 2900 },
  ],
  [
    { title: 'Checkout › promo code accepted', priority: 'p1', durationMs: 3300 },
    { title: 'Checkout › shipping quote updates', priority: 'p1', durationMs: 3800 },
    { title: 'Account › reorder from history', priority: 'p2', durationMs: 4100 },
  ],
];

/**
 * SCANNING of a Standard or Deep run (SPEC §4.7): the background SAST walk is awaited, response
 * headers are checked, low-confidence findings are verified while model calls remain, and the
 * dependency audit reports. Returns when the report starts.
 */
function scan(
  at: (atMs: number, event: RunEvent) => void,
  findings: { atMs: number; finding: FindingSummary }[],
  start: number,
  scanner: DemoScanner,
  score: () => HealthScore | null,
): number {
  at(start, { type: 'phase', phase: 'scanning', status: 'started', elapsedMs: start });
  at(start + 300, {
    type: 'log',
    level: 'info',
    message: 'scanning · SAST over the project folder, headers of 5 crawl responses',
  });
  const reported = demoScanFindings(scanner);
  reported.forEach((info, index) => {
    const atMs = start + 1200 + index * 600;
    const finding = securityEvent(info);
    at(atMs, { type: 'finding', finding });
    findings.push({ atMs, finding });
  });
  const summary = demoScannerSummary(scanner);
  const audit = summary.audit;
  const done = start + 1200 + reported.length * 600 + 1500;
  at(done - 400, {
    type: 'log',
    level: audit.status === 'completed' ? 'info' : 'warn',
    message:
      audit.status === 'completed'
        ? `dependency audit: ${String(audit.advisories ?? 0)} advisories from ${audit.registryOrigin ?? 'the registry'}`
        : audit.status === 'failed'
          ? `dependency audit did not complete: ${audit.message ?? 'failed'}`
          : `dependency audit not run: ${(audit.reason ?? 'not_run').replace(/_/g, ' ')}`,
  });
  if (scanner.incomplete === true) {
    at(done - 200, {
      type: 'log',
      level: 'warn',
      message: `scanner did not complete: its share of the budget ran out after ${String(summary.sast.filesScanned)} files`,
    });
  }
  at(done, { type: 'phase', phase: 'scanning', status: 'done', elapsedMs: done });
  const final = score();
  if (final !== null) {
    at(done + 1, { type: 'score_updated', score: final });
  }
  return done + 100;
}

/** How long PROBING runs in the demo (the real share is 1:30). */
const DEMO_PROBE_STEP_MS = 1400;

/**
 * PROBING of a Deep run (SPEC §9.7): after SCANNING, the probes run one request at a time against
 * the origins in scope and report findings as they find them. The managed run's question for the
 * reused admin service is sent while tests run and withdrawn 2 s after PROBING starts. A run
 * without an authorised origin skips the phase. Returns when the report starts.
 */
function probe(
  at: (atMs: number, event: RunEvent) => void,
  findings: { atMs: number; finding: FindingSummary }[],
  start: number,
  kind: DemoProbeKind,
  score: () => HealthScore | null,
): number {
  const summary = demoProbeSummary(kind);
  if (demoAsksAdmin(kind)) {
    const askedAt = 10_500;
    at(askedAt, {
      type: 'log',
      level: 'warn',
      message: `security probes need authorisation for ${DEMO_REUSED_ADMIN} (reused service admin)`,
      probeAuthorisation: demoAdminRequest(start - askedAt),
    });
  }
  if (summary.status === 'not_run') {
    at(start, { type: 'phase', phase: 'probing', status: 'skipped', elapsedMs: start });
    at(start + 50, {
      type: 'log',
      level: 'warn',
      message: `security probes not run: no origin was authorised (${summary.origins[0]?.origin ?? ''})`,
    });
    return start + 100;
  }
  at(start, { type: 'phase', phase: 'probing', status: 'started', elapsedMs: start });
  at(start + 200, {
    type: 'log',
    level: 'info',
    message: `probing · ${String(summary.origins.filter((origin) => origin.status === 'managed' || origin.status === 'pre_authorised' || origin.status === 'answered').length)} origin(s) in scope, at most 150 requests`,
  });
  const reported = demoProbeFindings(kind);
  reported.forEach((info, index) => {
    const atMs = start + 1200 + index * DEMO_PROBE_STEP_MS;
    const finding = probeEvent(info);
    at(atMs, { type: 'finding', finding });
    findings.push({ atMs, finding });
  });
  const done = start + 1200 + 6 * DEMO_PROBE_STEP_MS;
  if (summary.status === 'incomplete') {
    at(done - 300, {
      type: 'log',
      level: 'warn',
      message:
        'probing stopped at the run deadline: session after logout incomplete, login rate limit not run',
    });
  }
  at(done, { type: 'phase', phase: 'probing', status: 'done', elapsedMs: done });
  const final = score();
  if (final !== null) {
    at(done + 1, { type: 'score_updated', score: final });
  }
  return done + 100;
}

/**
 * ANALYZING and the adaptive rounds of a Standard run after the first RUNNING (SPEC §4.7):
 * round 1 adds six specs (one duplicate and one off-run page dropped), round 2 adds three, then
 * the round cap ends ADAPTING. Without a planner ADAPTING is skipped. Returns when the report
 * starts.
 */
function adaptiveRounds(
  at: (atMs: number, event: RunEvent) => void,
  finished: { priority: TestPriority; status: TestResultSummary['status']; endMs: number }[],
  start: number,
  planner: boolean,
): number {
  at(start, { type: 'phase', phase: 'analyzing', status: 'started', elapsedMs: start });
  at(start + 6000, {
    type: 'log',
    level: 'info',
    message: 'analyze done · 3 failure groups, 2 explained by the catalog',
  });
  at(start + 6000, { type: 'phase', phase: 'analyzing', status: 'done', elapsedMs: start + 6000 });
  if (!planner) {
    at(start + 6100, {
      type: 'phase',
      phase: 'adapting',
      status: 'skipped',
      elapsedMs: start + 6100,
    });
    at(start + 6100, {
      type: 'log',
      level: 'info',
      message: 'adapting skipped: no planner model can be used',
    });
    return start + 6200;
  }
  let t = start + 6100;
  const asks = [
    { requested: 8, focus: 5, duplicates: 1, irrelevant: 1 },
    { requested: 8, focus: 3, duplicates: 0, irrelevant: 0 },
  ];
  ADAPTIVE_SPECS.forEach((specs, index) => {
    const round = index + 1;
    const ask = asks[index] ?? { requested: 8, focus: 1, duplicates: 0, irrelevant: 0 };
    at(t, { type: 'phase', phase: 'adapting', status: 'started', elapsedMs: t });
    const asked = t + 22_000;
    at(asked, {
      type: 'log',
      level: 'info',
      message: `adaptive round ${String(round)}: requested ${String(ask.requested)} spec(s) for ${String(ask.focus)} focus area(s); ${String(specs.length)} accepted, ${String(ask.duplicates)} duplicate(s), ${String(ask.irrelevant)} irrelevant`,
    });
    at(asked, { type: 'phase', phase: 'adapting', status: 'done', elapsedMs: asked });
    at(asked + 100, { type: 'phase', phase: 'running', status: 'started', elapsedMs: asked + 100 });
    let last = asked;
    specs.forEach((spec, offset) => {
      const testId = `adapt-${String(round)}-${String(offset + 1)}`;
      const begin = asked + 300 + offset * 1400;
      const end = begin + spec.durationMs;
      last = Math.max(last, end);
      at(begin, { type: 'test_started', testId, title: spec.title });
      const status = spec.error === undefined ? 'passed' : 'failed';
      at(end, {
        type: 'test_finished',
        testId,
        result: {
          slug: spec.title.toLowerCase().replace(/\W+/g, '-'),
          status,
          priority: spec.priority,
          durationMs: spec.durationMs,
          failedStepIndex: status === 'failed' ? 3 : null,
          errorMessage: spec.error ?? null,
        },
      });
      finished.push({ priority: spec.priority, status, endMs: end });
    });
    const ran = last + 300;
    at(ran, { type: 'phase', phase: 'running', status: 'done', elapsedMs: ran });
    at(ran, {
      type: 'log',
      level: 'info',
      message: `round ${String(round)} done · ${String(specs.filter((spec) => spec.error === undefined).length)} passed, ${String(specs.filter((spec) => spec.error !== undefined).length)} failed`,
    });
    const failed = specs.some((spec) => spec.error !== undefined);
    if (failed) {
      at(ran, { type: 'phase', phase: 'analyzing', status: 'started', elapsedMs: ran });
      at(ran + 4000, { type: 'phase', phase: 'analyzing', status: 'done', elapsedMs: ran + 4000 });
      t = ran + 4100;
    } else {
      at(ran, { type: 'phase', phase: 'analyzing', status: 'skipped', elapsedMs: ran });
      t = ran + 100;
    }
  });
  at(t, {
    type: 'log',
    level: 'info',
    message: 'adapting ended: every adaptive round of this mode ran',
  });
  return t + 100;
}

export const DEMO_TARGET: RunTarget = { kind: 'managed', projectPath: DEMO_PROJECT_PATH };

/** Replays the stream up to `untilMs` (all of it by default) into a run state. */
export function replayDemoRun(
  init: { runId: string; startedAt: number; target?: RunTarget; mode?: RunMode },
  events: readonly TimedEvent[] = demoRunEvents({ startedAt: init.startedAt }),
  untilMs = Number.POSITIVE_INFINITY,
): RunState {
  let state = createRunState({
    runId: init.runId,
    mode: init.mode ?? 'quick',
    target: init.target ?? DEMO_TARGET,
    startedAt: init.startedAt,
  });
  for (const { atMs, event } of events) {
    if (atMs > untilMs) {
      break;
    }
    state = applyRunEvent(state, bindDemoEvent(event, init.runId), atMs);
  }
  return state;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const PASSING_GENERATED = {
  [DEMO_SPEC.guestOrder]: 'passed',
  [DEMO_SPEC.quantity]: 'passed',
  [DEMO_SPEC.proceed]: 'passed',
} as const;

/**
 * The preview's run history, newest first: #42 is the recorded run (a guest checkout that now
 * fails, a flaky quantity test, a healed checkout button); #41 before it had the guest checkout
 * passing and the empty-search test failing, so the History diff of #42 against #41 shows a new
 * failure, a fix, tests still failing and a newly flaky test. `latest: false` leaves #42 out (it
 * plays live instead).
 */
export function demoHistoryRuns(now: number, latest = true): RunState[] {
  const replay = (runId: string, startedAt: number, variant: DemoVariant = {}) =>
    replayDemoRun(
      {
        runId,
        startedAt,
        mode: variant.mode ?? 'quick',
        ...(variant.target === undefined ? {} : { target: variant.target }),
      },
      demoRunEvents({ ...variant, startedAt }),
    );
  const runs = [
    replay('41', now - 3 * HOUR - 27 * 60_000, {
      planner: true,
      outcomes: { ...PASSING_GENERATED, [DEMO_SPEC.emptySearch]: 'failed' },
    }),
    replay('40', now - DAY - 2 * HOUR, {
      planner: true,
      mode: 'standard',
      fixed: ['page_error', 'server_error'],
      outcomes: PASSING_GENERATED,
      scanner: { audit: 'no_consent' },
    }),
    replay('39', now - DAY - 7 * HOUR, {
      planner: true,
      fixed: ['page_error'],
      outcomes: { ...PASSING_GENERATED, [DEMO_SPEC.quantity]: 'flaky' },
    }),
    replay('38', now - 2 * DAY - 4 * HOUR, {
      planner: true,
      fixed: ['not_found'],
      outcomes: PASSING_GENERATED,
    }),
    replay('37', now - 2 * DAY - 9 * HOUR, {
      planner: true,
      mode: 'deep',
      fixed: ['page_error', 'server_error', 'not_found'],
      outcomes: PASSING_GENERATED,
      scanner: { audit: 'ran' },
      probes: 'managed',
    }),
    replay('36', now - 3 * DAY - 1 * HOUR, { fixed: ['page_error', 'server_error', 'not_found'] }),
    replay('35', now - 3 * DAY - 9 * HOUR, { apiFails: true }),
    // Deep runs of Phase 6: stopped at the deadline while probing, and an attach run whose
    // probe question was not answered.
    replay('34', now - 4 * DAY - 2 * HOUR, {
      planner: true,
      mode: 'deep',
      adaptive: true,
      fixed: ['page_error', 'not_found'],
      outcomes: PASSING_GENERATED,
      scanner: { audit: 'ran' },
      probes: 'deadline',
    }),
    replay('33', now - 4 * DAY - 6 * HOUR, {
      planner: true,
      mode: 'deep',
      adaptive: true,
      fixed: ['page_error', 'server_error', 'not_found'],
      outcomes: PASSING_GENERATED,
      target: { kind: 'attach', url: 'http://localhost:5173' },
      scanner: { audit: 'attach' },
      probes: 'not_authorised',
    }),
  ];
  return latest
    ? [replay('42', now - 28 * 60_000, { planner: true, visual: true }), ...runs]
    : runs;
}

/** Seed History and recent projects for the preview, relative to `now`. */
export function demoSeed(
  now: number,
  options: { latest?: boolean } = {},
): { history: RunState[]; projects: RecentProject[] } {
  const history = demoHistoryRuns(now, options.latest ?? true);
  const newest = history[0];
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
        ...(newest === undefined ? {} : { lastRun: lastOf(newest) }),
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
