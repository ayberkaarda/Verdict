import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunEventSchema, type TestSpec } from '@verdict/shared';
import { runCommand, type RunCommandOptions, type RunStages } from '@verdict/cli';

type BrowserStage = RunStages['browser'];
type CrawledPage = Parameters<BrowserStage['buildSmokeSpecs']>[0][number];
type SpecResult = Awaited<ReturnType<BrowserStage['runSpec']>>;
type BrowserPool = Awaited<ReturnType<BrowserStage['createBrowserPool']>>;

const SECRET = 'cli-Seeded-Secret-4d1e8b20';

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
    pageErrors: [{ t: 1, message: `TypeError: token ${SECRET} is invalid`, stack: null }],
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

function result(slug: string, status: SpecResult['status']): SpecResult {
  return {
    slug,
    status,
    cancelled: false,
    durationMs: 3,
    failedStepIndex: status === 'failed' ? 2 : null,
    errorMessage: status === 'failed' ? `page error: token ${SECRET} is invalid` : null,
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

function stages(options: { hang?: boolean } = {}): RunStages {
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
      createBrowserPool: () => Promise.resolve(pool),
      async crawl(_pool, crawlOptions) {
        const pages = [
          page(crawlOptions.startUrl),
          page(new URL('/about', crawlOptions.startUrl).href),
        ];
        for (const crawled of pages) crawlOptions.onPage(crawled);
        if (options.hang === true) await new Promise<never>(() => undefined);
        return { pages, cancelled: false, skippedByLimit: 0, durationMs: 1 };
      },
      buildSmokeSpecs: smoke,
      runSpec: (_pool, spec) =>
        Promise.resolve(result(spec.slug, spec.slug === 'smoke-home' ? 'passed' : 'failed')),
    },
  };
}

let root: string;
let dataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verdict-cli-run-'));
  dataDir = mkdtempSync(join(tmpdir(), 'verdict-cli-data-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { dev: 'node server.js' } }),
  );
  writeFileSync(join(root, '.env'), `SESSION_SECRET=${SECRET}\n`);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

function capture(): { stream: PassThrough; text: () => string } {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (chunk: Buffer) => (text += chunk.toString()));
  return { stream, text: () => text };
}

function options(overrides: Partial<RunCommandOptions>): RunCommandOptions {
  return {
    mode: 'quick',
    json: true,
    trustWorkspace: false,
    yes: false,
    allowNonLoopback: false,
    dataDir,
    ...overrides,
  };
}

describe('verdict run', () => {
  it('prints the RunEvent stream as NDJSON, ending with the summary, without secrets', async () => {
    const out = capture();
    const err = capture();
    const code = await runCommand(options({ path: root, trustWorkspace: true }), {
      stdout: out.stream,
      stderr: err.stream,
      engine: { stages: stages() },
    });
    expect(err.text()).toBe('');
    expect(code).toBe(0);
    const lines = out.text().trimEnd().split('\n');
    const events = lines.map((text) => RunEventSchema.parse(JSON.parse(text)));
    expect(events[0]).toMatchObject({ type: 'phase', phase: 'discovering', status: 'started' });
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'service_status',
        'page_discovered',
        'test_finished',
        'score_updated',
      ]),
    );
    const last = events.at(-1);
    expect(last?.type).toBe('run_finished');
    if (last?.type !== 'run_finished') throw new Error('no summary');
    expect(last.summary).toMatchObject({ status: 'completed', partial: false });
    expect(last.summary.tests).toMatchObject({ total: 2, passed: 1, failed: 1 });
    expect(last.summary.pages).toHaveLength(2);
    expect(last.summary.score).not.toBeNull();
    expect(out.text()).not.toContain(SECRET);
    expect(out.text()).toContain('[REDACTED');
  });

  it('refuses a managed run of an untrusted folder with exit code 2', async () => {
    const out = capture();
    const err = capture();
    const code = await runCommand(options({ path: root, yes: true }), {
      stdout: out.stream,
      stderr: err.stream,
      engine: { stages: stages() },
    });
    expect(code).toBe(2);
    expect(out.text()).toBe('');
    expect(err.text()).toMatch(/is not trusted.*--trust-workspace/);
  });

  it('asks in a TTY and trusts the folder only after a yes', async () => {
    const out = capture();
    const err = capture();
    const asked: string[] = [];
    const code = await runCommand(options({ path: root, json: false }), {
      stdout: out.stream,
      stderr: err.stream,
      ask: (question) => {
        asked.push(question);
        return Promise.resolve('y');
      },
      engine: { stages: stages() },
    });
    expect(code).toBe(0);
    expect(asked).toEqual(['Trust this folder? [y/N] ']);
    expect(err.text()).toMatch(/does not sandbox it/);
    expect(out.text()).toMatch(/Run completed in/);
  });

  it('attaches to the same untrusted folder', async () => {
    const out = capture();
    const code = await runCommand(options({ path: root, attach: 'http://localhost:4100/' }), {
      stdout: out.stream,
      stderr: capture().stream,
      engine: { stages: stages() },
    });
    expect(code).toBe(0);
    expect(out.text()).toContain('"starting_app","status":"skipped"');
  });

  it('refuses a non-loopback attach URL without the explicit setting', async () => {
    const err = capture();
    const code = await runCommand(options({ attach: 'http://192.0.2.7:8080/', yes: true }), {
      stdout: capture().stream,
      stderr: err.stream,
      engine: { stages: stages() },
    });
    expect(code).toBe(2);
    expect(err.text()).toMatch(/not a loopback address/);
    const allowed = await runCommand(
      options({ attach: 'http://192.0.2.7:8080/', yes: true, allowNonLoopback: true }),
      { stdout: capture().stream, stderr: capture().stream, engine: { stages: stages() } },
    );
    expect(allowed).toBe(0);
  });

  it('cancels on abort (Ctrl+C) with exit code 130', async () => {
    const out = capture();
    const controller = new AbortController();
    const running = runCommand(options({ attach: 'http://localhost:4100/' }), {
      stdout: out.stream,
      stderr: capture().stream,
      signal: controller.signal,
      engine: { stages: stages({ hang: true }) },
    });
    while (!out.text().includes('page_discovered')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const cancelledAt = Date.now();
    controller.abort();
    expect(await running).toBe(130);
    expect(Date.now() - cancelledAt).toBeLessThan(2_000);
    expect(out.text().trimEnd().split('\n').at(-1)).toContain('"status":"cancelled"');
  });
});
