// The browser stage as the orchestrator uses it: pool, crawler, smoke-spec builder and spec runner
// from core/browser (SPEC §3.2, §3.3, §5.2). It is injected so the orchestrator can be tested with
// fake stages and never starts a browser itself in those tests.

import {
  buildSmokeSpecs,
  crawl,
  createBrowserPool,
  EvidenceWriter,
  runSpec,
  type BrowserPool,
  type BrowserPoolOptions,
  type CrawledPage,
  type CrawlOptions,
  type CrawlResult,
  type RunSpecOptions,
  type SpecResult,
} from '../browser/index.js';
import type { TestSpec } from '@verdict/shared';
import type { StorageState } from '../auth/bootstrap.js';

export { EvidenceWriter };
export type { BrowserPool, CrawledPage, CrawlOptions, CrawlResult, RunSpecOptions, SpecResult };

/**
 * The authenticated state a spec runs with: the state file's path, or the state itself when it
 * is kept in memory only (session-only credentials, SPEC §10).
 */
export type SharedStorageState = string | StorageState;

/** `RunSpecOptions` with the storage state as AuthBootstrap shares it. */
export interface StageRunSpecOptions extends Omit<RunSpecOptions, 'storageState'> {
  readonly storageState?: SharedStorageState;
}

export interface BrowserStage {
  createBrowserPool(options: BrowserPoolOptions): Promise<BrowserPool>;
  crawl(pool: BrowserPool, options: CrawlOptions): Promise<CrawlResult>;
  buildSmokeSpecs(pages: readonly CrawledPage[]): TestSpec[];
  runSpec(pool: BrowserPool, spec: TestSpec, options: StageRunSpecOptions): Promise<SpecResult>;
}

/** The real browser stage (headless Chromium through Playwright). */
export const playwrightBrowserStage: BrowserStage = {
  createBrowserPool,
  crawl,
  buildSmokeSpecs,
  // Playwright's `newContext({ storageState })` takes the path or the state object alike, and the
  // runner hands the value through to it unchanged.
  runSpec: (pool, spec, options) => runSpec(pool, spec, options as RunSpecOptions),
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
