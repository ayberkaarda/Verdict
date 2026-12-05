// `verdict run` exit codes (PHASES Phase 4): 0 clean, 1 a failing test at or above `--fail-on`
// (default p0), 2 a run error, 130 cancelled.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TestSpec } from '@verdict/shared';
import {
  RUN_EXIT_CODES,
  runCommand,
  runExitCode,
  type RunCommandOptions,
  type RunStages,
} from '@verdict/cli';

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
      status: 'skipped',
      scanSucceeded: false,
      violations: [],
      byImpact: { minor: 0, moderate: 0, serious: 0, critical: 0 },
    },
    vitals: { lcpMs: null, cls: null, ttfbMs: null },
    screenshotPath: null,
    blocked: [],
    durationMs: 1,
  };
}

function result(slug: string, status: SpecResult['status']): SpecResult {
  return {
    slug,
    status,
    cancelled: false,
    durationMs: 3,
    failedStepIndex: status === 'failed' ? 0 : null,
    errorMessage: status === 'failed' ? 'expected 200' : null,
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

/** Smoke specs: the home page is p0, every other page p1. */
function smoke(pages: readonly CrawledPage[]): TestSpec[] {
  return pages.map((crawled) => {
    const path = new URL(crawled.url).pathname;
    return {
      slug: `smoke${path === '/' ? '-home' : path.replaceAll('/', '-')}`,
      title: `Smoke: ${path}`,
      category: 'smoke',
      priority: path === '/' ? 'p0' : 'p1',
      requiresAuth: false,
      origin: 'smoke',
      steps: [{ action: 'goto', path }],
    };
  });
}

function stages(
  outcome: (slug: string) => SpecResult['status'],
  options: { readonly noBrowser?: boolean; readonly crawlFails?: boolean } = {},
): RunStages {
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
      launch: () => {
        input.onStatus({ service: 'web', status: 'up', url: 'http://localhost:4100' });
        return Promise.resolve([
          {
            name: 'web',
            status: 'up',
            origin: 'http://localhost:4100',
            servesHtml: true,
            error: undefined,
            stderrTail: [],
          },
        ]);
      },
      teardown: () => Promise.resolve({ survivors: [], busyPorts: [], unverifiable: 0 }),
    }),
    checkReachable: () => Promise.resolve({ ok: true, status: 200 }),
    browser: {
      createBrowserPool: () =>
        options.noBrowser === true
          ? Promise.reject(new Error('the browser could not be started'))
          : Promise.resolve(pool),
      crawl(_pool, crawlOptions) {
        if (options.crawlFails === true) return Promise.reject(new Error('crawler failed'));
        const pages = [
          page(crawlOptions.startUrl),
          page(new URL('/about', crawlOptions.startUrl).href),
        ];
        for (const crawled of pages) crawlOptions.onPage(crawled);
        return Promise.resolve({ pages, cancelled: false, skippedByLimit: 0, durationMs: 1 });
      },
      buildSmokeSpecs: smoke,
      runSpec: (_pool, spec) => Promise.resolve(result(spec.slug, outcome(spec.slug))),
    },
  };
}

let root: string;
let dataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verdict-cli-exit-'));
  dataDir = mkdtempSync(join(tmpdir(), 'verdict-cli-exit-data-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { dev: 'node server.js' } }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

function options(overrides: Partial<RunCommandOptions> = {}): RunCommandOptions {
  return {
    path: root,
    mode: 'quick',
    json: true,
    trustWorkspace: true,
    yes: false,
    allowNonLoopback: false,
    noLlm: true,
    dataDir,
    ...overrides,
  };
}

async function exitCode(
  outcome: (slug: string) => SpecResult['status'],
  overrides: Partial<RunCommandOptions> = {},
  stageOptions: Parameters<typeof stages>[1] = {},
): Promise<{ code: number; stderr: string }> {
  const stderr = new PassThrough();
  let text = '';
  stderr.on('data', (chunk: Buffer) => (text += chunk.toString()));
  const code = await runCommand(options(overrides), {
    stdout: new PassThrough(),
    stderr,
    engine: { stages: stages(outcome, stageOptions) },
  });
  return { code, stderr: text };
}

describe('verdict run exit codes', () => {
  it('is 0 for a clean run', async () => {
    expect((await exitCode(() => 'passed')).code).toBe(0);
  }, 30_000);

  it('is 1 when a p0 test fails', async () => {
    const outcome = (slug: string): SpecResult['status'] =>
      slug === 'smoke-home' ? 'failed' : 'passed';
    expect((await exitCode(outcome)).code).toBe(1);
  }, 30_000);

  it('is 1 when a p0 test times out', async () => {
    const outcome = (slug: string): SpecResult['status'] =>
      slug === 'smoke-home' ? 'timeout' : 'passed';
    expect((await exitCode(outcome)).code).toBe(1);
  }, 30_000);

  it('ignores a failing p1 test by default and fails on it with --fail-on p1', async () => {
    const outcome = (slug: string): SpecResult['status'] =>
      slug === 'smoke-about' ? 'failed' : 'passed';
    expect((await exitCode(outcome)).code).toBe(0);
    expect((await exitCode(outcome, { failOn: 'p0' })).code).toBe(0);
    expect((await exitCode(outcome, { failOn: 'p1' })).code).toBe(1);
  }, 60_000);

  it('is 2 for a run that failed', async () => {
    const { code } = await exitCode(() => 'passed', {}, { noBrowser: true });
    expect(code).toBe(2);
  }, 30_000);

  it('is 2 when the crawler fails before the first page', async () => {
    const { code } = await exitCode(() => 'passed', {}, { crawlFails: true });
    expect(code).toBe(2);
  }, 30_000);

  it('is 2 for a refused run and for a usage error', async () => {
    const refused = await exitCode(() => 'passed', { trustWorkspace: false });
    expect(refused.code).toBe(2);
    const usage = await exitCode(() => 'passed', { failOn: 'p2' });
    const database = await exitCode(() => 'passed', { dataDir: join(root, 'package.json') });
    expect(database.code).toBe(2);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain('--fail-on');
  }, 30_000);
});

describe('runExitCode', () => {
  it('maps outcomes and failing priorities', () => {
    const none = new Set<'p0' | 'p1' | 'p2'>();
    expect(runExitCode({ status: 'completed', partialReason: null }, none, 'p0')).toBe(
      RUN_EXIT_CODES.completed,
    );
    expect(runExitCode({ status: 'completed', partialReason: null }, new Set(['p2']), 'p1')).toBe(
      0,
    );
    expect(runExitCode({ status: 'completed', partialReason: null }, new Set(['p1']), 'p0')).toBe(
      0,
    );
    expect(runExitCode({ status: 'completed', partialReason: null }, new Set(['p1']), 'p1')).toBe(
      1,
    );
    expect(runExitCode({ status: 'completed', partialReason: null }, new Set(['p0']), 'p0')).toBe(
      1,
    );
    expect(runExitCode({ status: 'failed', partialReason: null }, new Set(['p0']), 'p0')).toBe(2);
    expect(runExitCode({ status: 'cancelled', partialReason: null }, none, 'p0')).toBe(
      RUN_EXIT_CODES.cancelled,
    );
    // The app never started: a run error, not a clean run.
    expect(runExitCode({ status: 'completed', partialReason: 'startup' }, none, 'p0')).toBe(2);
    expect(runExitCode({ status: 'completed', partialReason: 'crawl_failed' }, none, 'p0')).toBe(2);
    // Another partial report is still a completed run.
    expect(runExitCode({ status: 'completed', partialReason: 'run_budget' }, none, 'p0')).toBe(0);
  });
});
