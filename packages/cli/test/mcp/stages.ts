import type { RunStages } from '@verdict/cli';

// Engine stages without a browser or child processes: one crawled page, a passing home smoke spec
// and a failing one, so a run has a failed result with a failure bundle.

type BrowserStage = RunStages['browser'];
type CrawledPage = Parameters<BrowserStage['buildSmokeSpecs']>[0][number];
type SpecResult = Awaited<ReturnType<BrowserStage['runSpec']>>;
type BrowserPool = Awaited<ReturnType<BrowserStage['createBrowserPool']>>;

function page(url: string): CrawledPage {
  return {
    index: 0,
    depth: 0,
    url,
    requestedUrl: url,
    status: 200,
    navigationError: null,
    title: null,
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
    axe: {
      status: 'ok',
      scanSucceeded: true,
      violations: [],
      byImpact: { minor: 0, moderate: 0, serious: 0, critical: 0 },
    },
    vitals: { lcpMs: null, cls: null, ttfbMs: null },
    screenshotPath: null,
    blocked: [],
    durationMs: 1,
  };
}

function result(slug: string, failed: boolean): SpecResult {
  return {
    slug,
    status: failed ? 'failed' : 'passed',
    cancelled: false,
    durationMs: 3,
    failedStepIndex: failed ? 0 : null,
    errorMessage: failed ? 'page error: boom' : null,
    actionHistory: [],
    finalUrl: null,
    documentStatus: 200,
    pageErrors: [],
    consoleErrors: [],
    httpErrors: [],
    transportFailures: [],
    blocked: [],
    evidence: [],
  };
}

export interface StubLog {
  readonly launches: string[];
  beforeLaunch?: () => Promise<void>;
  reuse?: boolean;
}

export function stubStages(log: StubLog = { launches: [] }): RunStages {
  const pool = {
    workers: 1,
    closed: false,
    close: () => Promise.resolve(),
  } as unknown as BrowserPool;
  return {
    discover: () =>
      Promise.resolve({
        projectName: 'demo',
        fingerprint: 'sha256:x',
        cacheHit: false,
        routes: ['/'],
        dynamicSecrets: [],
        launchPlan: {
          kind: 'single',
          services: [
            {
              name: 'web',
              cwd: '.',
              command: { pm: 'npm', verb: 'run', script: 'dev' },
              healthPath: '/',
              servesHtml: true,
            },
          ],
          entryService: 'web',
        },
      }),
    createApp: (input) => ({
      launch: async () => {
        log.launches.push('web');
        await log.beforeLaunch?.();
        const status = log.reuse === true ? 'reused' : 'up';
        input.onStatus({ service: 'web', status, url: 'http://127.0.0.1:4100' });
        return [
          {
            name: 'web',
            status,
            origin: 'http://127.0.0.1:4100',
            servesHtml: true,
            error: undefined,
            stderrTail: [],
          },
        ];
      },
      teardown: () => Promise.resolve({ survivors: [], busyPorts: [], unverifiable: 0 }),
    }),
    checkReachable: () => Promise.resolve({ ok: true, status: 200 }),
    browser: {
      createBrowserPool: () => Promise.resolve(pool),
      crawl(_pool, crawlOptions) {
        const pages = [
          page(crawlOptions.startUrl),
          page(new URL('/about', crawlOptions.startUrl).href),
        ];
        for (const crawled of pages) crawlOptions.onPage(crawled);
        return Promise.resolve({ pages, cancelled: false, skippedByLimit: 0, durationMs: 1 });
      },
      buildSmokeSpecs: (pages) =>
        pages.map((crawled) => {
          const path = new URL(crawled.url).pathname;
          return {
            slug: `smoke${path === '/' ? '-home' : path.replaceAll('/', '-')}`,
            title: `Smoke: ${path}`,
            category: 'smoke' as const,
            priority: path === '/' ? ('p0' as const) : ('p1' as const),
            requiresAuth: false,
            origin: 'smoke' as const,
            steps: [{ action: 'goto' as const, path }],
          };
        }),
      runSpec: (_pool, spec) => Promise.resolve(result(spec.slug, spec.slug !== 'smoke-home')),
    },
  };
}
