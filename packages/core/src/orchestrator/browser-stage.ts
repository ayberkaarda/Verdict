// The browser stage as the orchestrator uses it: pool, crawler, smoke-spec builder and spec runner
// from core/browser (SPEC §3.2, §3.3, §5.2). It is injected so the orchestrator can be tested with
// fake stages and never starts a browser itself in those tests.

import {
  buildSmokeSpecs,
  crawl,
  createBrowserPool,
  EvidenceWriter,
  runSpec,
  runSpecWithRetry,
  type BrowserPool,
  type BrowserPoolOptions,
  type CrawledPage,
  type CrawlOptions,
  type CrawlResult,
  type RetriedSpecResult,
  type RetryHooks,
  type RunnerFindingDraft,
  type RunSpecOptions,
  type SpecResult,
} from '../browser/index.js';
import type { TestSpec, Viewport } from '@verdict/shared';
import type { StorageState } from '../auth/bootstrap.js';
import type { OriginSet } from '../network/origin-set.js';
import { captureVisual } from '../visual/capture.js';

export { EvidenceWriter };
export type {
  BrowserPool,
  CrawledPage,
  CrawlOptions,
  CrawlResult,
  RetriedSpecResult,
  RetryHooks,
  RunnerFindingDraft,
  RunSpecOptions,
  SpecResult,
};

/**
 * The authenticated state a spec runs with: the state file's path, or the state itself when it
 * is kept in memory only (session-only credentials, SPEC §10).
 */
export type SharedStorageState = string | StorageState;

/** One visual capture of a kept page (SPEC §9.5). */
export interface VisualPageCapture {
  /** The crawled page's URL; it must be on an origin of the run's OriginSet. */
  readonly url: string;
  readonly originSet: OriginSet;
  readonly viewport: Viewport;
  /** Navigation and capture each get at most this long. */
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/** `RunSpecOptions`: its storage state takes the path or the state as AuthBootstrap shares it. */
export type StageRunSpecOptions = RunSpecOptions;

export interface BrowserStage {
  createBrowserPool(options: BrowserPoolOptions): Promise<BrowserPool>;
  crawl(pool: BrowserPool, options: CrawlOptions): Promise<CrawlResult>;
  buildSmokeSpecs(pages: readonly CrawledPage[]): TestSpec[];
  runSpec(pool: BrowserPool, spec: TestSpec, options: StageRunSpecOptions): Promise<SpecResult>;
  /**
   * `runSpec` with the flaky retry (SPEC §9.1): a failure is retried once in a fresh context.
   * Stages without it run every spec once. `hooks.onFirstAttempt` receives attempt 1 as soon as
   * it completes, before any retry starts.
   */
  runSpecWithRetry?(
    pool: BrowserPool,
    spec: TestSpec,
    options: StageRunSpecOptions,
    hooks?: RetryHooks,
  ): Promise<RetriedSpecResult>;
  /**
   * Opens `url` in a policed context of the pool and returns a PNG of the fixed viewport, or
   * `null` when the page is outside the OriginSet or cannot be captured. Stages without it run no
   * visual regression.
   */
  captureVisual?(pool: BrowserPool, capture: VisualPageCapture): Promise<Buffer | null>;
}

/** The real visual capture: navigate in a fresh policed context, then `captureVisual`. */
async function capturePage(pool: BrowserPool, capture: VisualPageCapture): Promise<Buffer | null> {
  if (!capture.originSet.has(capture.url)) return null;
  return pool.withContext(
    async (context) => {
      const page = await context.newPage();
      try {
        await page.setViewportSize(capture.viewport);
        await page.goto(capture.url, { waitUntil: 'load', timeout: capture.timeoutMs });
        return await captureVisual(page, {
          originSet: capture.originSet,
          viewport: capture.viewport,
          timeoutMs: capture.timeoutMs,
        });
      } catch {
        return null;
      } finally {
        await page.close().catch(() => undefined);
      }
    },
    { originSet: capture.originSet, signal: capture.signal },
  );
}

/** The real browser stage (headless Chromium through Playwright). */
export const playwrightBrowserStage: BrowserStage = {
  createBrowserPool,
  crawl,
  buildSmokeSpecs,
  runSpec,
  runSpecWithRetry,
  captureVisual: capturePage,
};

/** Per-action and per-test timeouts for smoke specs (SPEC §5.2). */
export const SMOKE_ACTION_TIMEOUT_MS = 5_000;
export const SMOKE_TEST_TIMEOUT_MS = 30_000;

/**
 * Errors counted for `page_discovered` and the page list. Console messages the browser logs itself
 * repeat HTTP errors and transport failures, so only the page's own are counted.
 */
export function pageErrorCount(page: CrawledPage): number {
  return (
    page.pageErrors.length +
    page.consoleErrors.filter((entry) => entry.source === 'page').length +
    page.httpErrors.length +
    page.failedRequests.length
  );
}

/**
 * Runs `spec` through the stage's retry when it has one, otherwise once. `hooks.onFirstAttempt`
 * receives attempt 1 as soon as it completes either way.
 */
export async function runWithRetry(
  stage: BrowserStage,
  pool: BrowserPool,
  spec: TestSpec,
  options: StageRunSpecOptions,
  hooks: RetryHooks = {},
): Promise<RetriedSpecResult> {
  if (stage.runSpecWithRetry !== undefined) {
    return stage.runSpecWithRetry(pool, spec, options, hooks);
  }
  const result = await stage.runSpec(pool, spec, options);
  hooks.onFirstAttempt?.(result);
  return { ...result, attempts: 1, attemptResults: [result], runnerFinding: null };
}
