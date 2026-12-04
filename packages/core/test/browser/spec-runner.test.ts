import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TestSpecSchema, type StepInput, type TestSpec } from '@verdict/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildSmokeSpecs,
  createBrowserPool,
  runSpec,
  type BrowserPool,
  type CrawledPage,
  type RunSpecOptions,
} from '../../src/browser/index.js';
import { OriginSet } from '../../src/network/index.js';
import { createRedactor } from '../../src/security/index.js';
import { SECRET, startSeededApp, type SeededApp } from './app.js';

const redactor = createRedactor({ dynamicSecrets: [SECRET] });
const poolController = new AbortController();
let seeded: SeededApp;
let pool: BrowserPool;
let evidenceDir: string;

beforeAll(async () => {
  evidenceDir = await mkdtemp(join(tmpdir(), 'verdict-spec-'));
  seeded = await startSeededApp();
  pool = await createBrowserPool({ workers: 2, headless: true, signal: poolController.signal });
}, 60_000);

afterAll(async () => {
  poolController.abort();
  await pool.close();
  await seeded.close();
  await rm(evidenceDir, { recursive: true, force: true });
});

function options(overrides: Partial<RunSpecOptions> = {}): RunSpecOptions {
  return {
    baseUrl: seeded.app.origin,
    originSet: new OriginSet([seeded.app.origin, seeded.deadOrigin]),
    evidenceDir,
    redactor,
    signal: new AbortController().signal,
    actionTimeoutMs: 5000,
    testTimeoutMs: 30_000,
    ...overrides,
  };
}

function smoke(path: string): TestSpec {
  const page = { index: 0, url: `${seeded.app.origin}${path}` } as CrawledPage;
  const [spec] = buildSmokeSpecs([page]);
  if (!spec) throw new Error('no spec');
  return spec;
}

function spec(slug: string, steps: StepInput[]): TestSpec {
  return TestSpecSchema.parse({
    slug,
    title: slug,
    category: 'smoke',
    priority: 'p1',
    requiresAuth: false,
    origin: 'smoke',
    steps,
  });
}

describe('runSpec', () => {
  it('passes a healthy page and records the action history', async () => {
    const result = await runSpec(pool, smoke('/d1'), options());
    expect(result.status).toBe('passed');
    expect(result.documentStatus).toBe(200);
    expect(result.evidence).toEqual([]);
    expect(result.actionHistory).toHaveLength(8);
    expect(result.actionHistory.map((e) => e.phase).slice(0, 2)).toEqual(['before', 'after']);
    expect(result.actionHistory.every((e) => e.phase === 'before' || e.ok === true)).toBe(true);
  }, 30_000);

  it('fails on a page error with redacted evidence', async () => {
    const result = await runSpec(pool, smoke('/throws'), options());
    expect(result.status).toBe('failed');
    expect(result.failedStepIndex).toBe(2);
    expect(result.pageErrors).toHaveLength(1);
    expect(result.consoleErrors).toEqual([]);
    const kinds = result.evidence.map((e) => e.kind);
    expect(kinds).toEqual(['screenshot', 'aria_snapshot', 'console', 'page_error']);
    for (const { path, kind } of result.evidence) {
      if (kind === 'screenshot') continue;
      expect(await readFile(path, 'utf8')).not.toContain(SECRET);
    }
    const aria = result.evidence.find((e) => e.kind === 'aria_snapshot');
    expect(await readFile(aria?.path ?? '', 'utf8')).toContain('heading "Throws"');
    expect(JSON.stringify(result)).not.toContain(SECRET);
  }, 30_000);

  it('reports a 500 as a server error with its body preview', async () => {
    const result = await runSpec(pool, smoke('/calls-500'), options());
    expect(result.status).toBe('failed');
    expect(result.failedStepIndex).toBe(3);
    expect(result.transportFailures).toEqual([]);
    const http = result.evidence.find((e) => e.kind === 'http_response');
    const body = await readFile(http?.path ?? '', 'utf8');
    expect(body).toContain('"status": 500');
    expect(body).toContain('internal failure [REDACTED:');
    expect(body).not.toContain(SECRET);
  }, 30_000);

  it('names every failing endpoint in the server error message', async () => {
    const result = await runSpec(pool, smoke('/calls-two-500'), options());
    expect(result.status).toBe('failed');
    expect(result.failedStepIndex).toBe(3);
    const origin = seeded.app.origin;
    // Distinct endpoints in order of first failure; the responses may arrive in either order.
    const message = result.errorMessage ?? '';
    expect(message.startsWith('3 server errors: ')).toBe(true);
    expect(message).toContain(`500 ${origin}/api/fail (x2)`);
    expect(message).toContain(`503 ${origin}/api/also-fails`);
  }, 30_000);

  it('evaluates expect_response and expect_no_console_errors', async () => {
    const response = await runSpec(
      pool,
      spec('response-ok', [
        { action: 'goto', path: '/calls-500' },
        { action: 'expect_response', urlPattern: '/api/*', status: 500 },
      ]),
      options(),
    );
    expect(response.status).toBe('passed');
    const consoleSpec = await runSpec(
      pool,
      spec('console-fails', [
        { action: 'goto', path: '/console' },
        { action: 'expect_no_console_errors' },
      ]),
      options(),
    );
    expect(consoleSpec.status).toBe('failed');
    expect(consoleSpec.errorMessage).toContain('1 console error');
  }, 30_000);

  it('refuses a goto outside the OriginSet', async () => {
    // Bypasses the DSL schema to exercise the runner's own check.
    const foreign: TestSpec = {
      ...smoke('/d1'),
      slug: 'goto-foreign',
      steps: [{ action: 'goto', path: '//evil.test/x' }],
    };
    const result = await runSpec(pool, foreign, options());
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toBe('Not a relative app path');
    expect(seeded.foreign.paths).toEqual([]);
  }, 30_000);

  it('times out at testTimeoutMs', async () => {
    const result = await runSpec(pool, smoke('/d1'), options({ testTimeoutMs: 800 }));
    expect(result.status).toBe('timeout');
    expect(result.evidence.map((e) => e.kind)).toContain('console');
  }, 30_000);

  it('cancels within 2 s', async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = runSpec(pool, smoke('/slow'), options({ signal: abort.signal }));
    setTimeout(() => {
      abort.abort();
    }, 300);
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(result.status).toBe('skipped');
    expect(Date.now() - started).toBeLessThan(2000);
  }, 10_000);

  it('rejects work after the pool signal aborts', async () => {
    const controller = new AbortController();
    const own = await createBrowserPool({ workers: 1, headless: true, signal: controller.signal });
    const started = Date.now();
    const pending = runSpec(own, smoke('/slow'), options());
    setTimeout(() => {
      controller.abort();
    }, 300);
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    await own.close();
  }, 15_000);
});
