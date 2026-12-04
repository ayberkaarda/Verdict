import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunEvent } from '@verdict/shared';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { buildSmokeSpecs } from '../../src/browser/index.js';
import type { BrowserPool, CrawledPage, SpecResult } from '../../src/browser/index.js';
import type {
  AppStage,
  AppStageInput,
  BrowserStage,
  RunStages,
  StartedService,
} from '../../src/orchestrator/index.js';
import type { LaunchPlan } from '../../src/project/types.js';

export const SEEDED_SECRET = 'seeded-Secret-Value-9f3c2a71';

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** A temporary project folder with scripts, a lockfile and a `.env` holding the seeded secret. */
export function makeProject(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'verdict-orch-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'demo',
      scripts: { dev: 'node server.js', build: 'tsc && vite build' },
    }),
  );
  writeFileSync(join(root, 'server.js'), 'require("http").createServer().listen(3000);\n');
  writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  writeFileSync(join(root, '.env'), `API_TOKEN=${SEEDED_SECRET}\n`);
  return {
    root,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function makeDataDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'verdict-data-'));
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function memoryDb(): DatabaseService {
  return createDatabase({ filePath: ':memory:' });
}

export function fakePage(url: string, overrides: Partial<CrawledPage> = {}): CrawledPage {
  return {
    index: 0,
    depth: 0,
    url,
    requestedUrl: url,
    status: 200,
    navigationError: null,
    title: 'Demo',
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
    vitals: { lcpMs: 120, cls: 0, ttfbMs: 20 },
    screenshotPath: null,
    blocked: [],
    durationMs: 5,
    ...overrides,
  };
}

export function fakeResult(
  slug: string,
  status: SpecResult['status'],
  errorMessage: string | null = null,
): SpecResult {
  return {
    slug,
    status,
    cancelled: false,
    durationMs: 12,
    failedStepIndex: status === 'failed' ? 2 : null,
    errorMessage,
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

export interface FakeBrowserOptions {
  /** Pages the crawler reports, in order. */
  readonly pages: readonly CrawledPage[];
  /** Delay before each page. */
  readonly pageDelayMs?: number;
  /** Ignore the abort signal and never finish (to test cancel without cooperation). */
  readonly hangCrawl?: boolean;
  readonly specDelayMs?: number | ((slug: string) => number);
  readonly specResult?: (slug: string) => SpecResult;
  /** Called when a spec's browser context has been acquired, before its first step. */
  readonly onSpecStart?: (slug: string) => void;
  /** Shared with the test, so it can interleave its own entries. */
  readonly timeline?: string[];
}

export interface FakeBrowserState {
  poolClosed: boolean;
  specsRun: string[];
  /** The `storageState` each spec was run with. */
  storageStates: Map<string, unknown>;
  /** `granted` whenever the pool hands out a context, `run:<slug>` when a spec starts in it. */
  timeline: string[];
}

export function fakeBrowser(options: FakeBrowserOptions): {
  stage: BrowserStage;
  state: FakeBrowserState;
} {
  const state: FakeBrowserState = {
    poolClosed: false,
    specsRun: [],
    storageStates: new Map(),
    timeline: options.timeline ?? [],
  };
  /** A pool with `workers` context slots, like the real one; contexts are empty stand-ins. */
  const makePool = (workers: number): BrowserPool => {
    let active = 0;
    const waiting: (() => void)[] = [];
    const pool = {
      workers,
      closed: false,
      async withContext<T>(fn: (ctx: never, policy: never) => Promise<T>): Promise<T> {
        if (active >= workers) {
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
          });
        } else active += 1;
        state.timeline.push('granted');
        try {
          return await fn({} as never, {} as never);
        } finally {
          const next = waiting.shift();
          if (next === undefined) active -= 1;
          else next();
        }
      },
      close: () => {
        state.poolClosed = true;
        return Promise.resolve();
      },
    };
    return pool;
  };
  const specDelay = (slug: string): number =>
    typeof options.specDelayMs === 'function'
      ? options.specDelayMs(slug)
      : (options.specDelayMs ?? 5);
  const stage: BrowserStage = {
    createBrowserPool: (poolOptions) => Promise.resolve(makePool(Math.max(1, poolOptions.workers))),
    async crawl(_pool, crawlOptions) {
      const seen: CrawledPage[] = [];
      for (const page of options.pages) {
        await delay(
          options.pageDelayMs ?? 5,
          options.hangCrawl === true ? undefined : crawlOptions.signal,
        );
        if (crawlOptions.signal.aborted && options.hangCrawl !== true) break;
        seen.push(page);
        crawlOptions.onPage(page);
      }
      if (options.hangCrawl === true) await new Promise<never>(() => undefined);
      return {
        pages: seen,
        cancelled: crawlOptions.signal.aborted,
        skippedByLimit: 0,
        durationMs: 1,
      };
    },
    buildSmokeSpecs,
    async runSpec(pool, spec, runOptions) {
      state.specsRun.push(spec.slug);
      state.storageStates.set(spec.slug, runOptions.storageState);
      return pool.withContext(
        async () => {
          state.timeline.push(`run:${spec.slug}`);
          options.onSpecStart?.(spec.slug);
          await delay(specDelay(spec.slug), runOptions.signal);
          if (runOptions.signal.aborted)
            return { ...fakeResult(spec.slug, 'skipped'), cancelled: true };
          return options.specResult?.(spec.slug) ?? fakeResult(spec.slug, 'passed');
        },
        { originSet: runOptions.originSet, signal: runOptions.signal },
      );
    },
  };
  return { stage, state };
}

export const demoPlan: LaunchPlan = {
  kind: 'single',
  services: [
    {
      name: 'web',
      cwd: '.',
      command: { pm: 'pnpm', verb: 'run', script: 'dev' },
      expectedPort: 3000,
      healthPath: '/',
      servesHtml: true,
    },
  ],
  entryService: 'web',
};

export interface FakeAppOptions {
  readonly services?: readonly StartedService[];
  /** `launch` never resolves on its own (it still rejects when aborted through the race). */
  readonly hangLaunch?: boolean;
  readonly teardownMs?: number;
}

export interface FakeStagesState {
  teardowns: number;
  /** The deadline each teardown call was given. */
  teardownTimeouts: (number | undefined)[];
  launched: boolean;
  appInput: AppStageInput | undefined;
}

export function fakeStages(
  browser: BrowserStage,
  app: FakeAppOptions = {},
  plan: LaunchPlan | null = demoPlan,
): { stages: RunStages; state: FakeStagesState } {
  const state: FakeStagesState = {
    teardowns: 0,
    teardownTimeouts: [],
    launched: false,
    appInput: undefined,
  };
  const services = app.services ?? [
    {
      name: 'web',
      status: 'up',
      origin: 'http://localhost:3000',
      servesHtml: true,
      error: undefined,
      stderrTail: [],
    },
  ];
  const stages: RunStages = {
    browser,
    discover: () =>
      Promise.resolve({
        projectName: 'demo',
        fingerprint: 'sha256:demo',
        cacheHit: true,
        launchPlan: plan,
        routes: ['/', '/about'],
        dynamicSecrets: [],
      }),
    createApp(input): AppStage {
      state.appInput = input;
      let settled = false;
      return {
        services: () =>
          settled
            ? services
            : services.map((service) => ({ ...service, status: 'starting', origin: undefined })),
        async launch() {
          state.launched = true;
          for (const service of services)
            input.onStatus({ service: service.name, status: 'starting' });
          if (app.hangLaunch === true) await new Promise<never>(() => undefined);
          settled = true;
          for (const service of services) {
            input.onStatus({
              service: service.name,
              status: service.status,
              ...(service.origin === undefined ? {} : { url: service.origin }),
              ...(service.error === undefined ? {} : { detail: service.error }),
            });
          }
          return services;
        },
        async teardown(options) {
          state.teardowns += 1;
          state.teardownTimeouts.push(options?.timeoutMs);
          await delay(app.teardownMs ?? 0);
          return { survivors: [], busyPorts: [], unverifiable: 0 };
        },
      };
    },
    checkReachable: () => Promise.resolve({ ok: true, status: 200 }),
  };
  return { stages, state };
}

/** Collects events per run in emission order. */
export function collect(): { events: RunEvent[]; listener: (event: RunEvent) => void } {
  const events: RunEvent[] = [];
  return { events, listener: (event) => events.push(event) };
}

export function phases(events: readonly RunEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === 'phase' ? [`${event.phase}:${event.status}`] : [],
  );
}
