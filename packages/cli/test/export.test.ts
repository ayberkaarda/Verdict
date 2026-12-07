// `verdict export <runId|--latest> --out <dir>`: the specs a run executed go to the exporter with
// the origin the run tested.
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SharedReportSchema, type RunEvent, type TestSpec } from '@verdict/shared';
import {
  exportCommand,
  registerExportCommand,
  runCommand,
  type RunStages,
  type SpecExporter,
} from '@verdict/cli';

type BrowserStage = RunStages['browser'];
type CrawledPage = Parameters<BrowserStage['buildSmokeSpecs']>[0][number];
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

function stages(apiFirst: boolean): RunStages {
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
          kind: apiFirst ? 'multi' : 'single',
          services: [
            ...(apiFirst
              ? [
                  {
                    name: 'api',
                    cwd: '.',
                    command: { pm: 'npm' as const, verb: 'run' as const, script: 'dev' },
                    healthPath: '/',
                    servesHtml: false,
                  },
                ]
              : []),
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
          ...(apiFirst
            ? [
                {
                  name: 'api',
                  status: 'up' as const,
                  origin: 'http://localhost:4200',
                  servesHtml: false,
                  error: undefined,
                  stderrTail: [],
                },
              ]
            : []),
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
      crawl(_pool, crawlOptions) {
        const pages = [
          page(crawlOptions.startUrl),
          page(new URL('/about', crawlOptions.startUrl).href),
        ];
        for (const crawled of pages) crawlOptions.onPage(crawled);
        return Promise.resolve({ pages, cancelled: false, skippedByLimit: 0, durationMs: 1 });
      },
      buildSmokeSpecs: (pages) =>
        pages.map((crawled): TestSpec => {
          const path = new URL(crawled.url).pathname;
          return {
            slug: `smoke${path === '/' ? '-home' : path.replaceAll('/', '-')}`,
            title: `Smoke: ${path}`,
            category: 'smoke',
            priority: 'p1',
            requiresAuth: false,
            origin: 'smoke',
            steps: [{ action: 'goto', path }],
          };
        }),
      runSpec: (_pool, spec) =>
        Promise.resolve({
          slug: spec.slug,
          status: 'passed',
          cancelled: false,
          durationMs: 1,
          failedStepIndex: null,
          errorMessage: null,
          actionHistory: [],
          finalUrl: null,
          documentStatus: 200,
          pageErrors: [],
          consoleErrors: [],
          httpErrors: [],
          transportFailures: [],
          blocked: [],
          evidence: [],
        }),
    },
  };
}

let root: string;
let dataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verdict-cli-export-'));
  dataDir = mkdtempSync(join(tmpdir(), 'verdict-cli-export-data-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { dev: 'node server.js' } }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

/** Runs once and returns the run id. */
async function runOnce(apiFirst = false): Promise<string> {
  const out = new PassThrough();
  let text = '';
  out.on('data', (chunk: Buffer) => (text += chunk.toString()));
  const code = await runCommand(
    {
      path: root,
      mode: 'quick',
      json: true,
      trustWorkspace: true,
      yes: false,
      allowNonLoopback: false,
      noLlm: true,
      dataDir,
    },
    { stdout: out, stderr: new PassThrough(), engine: { stages: stages(apiFirst) } },
  );
  expect(code).toBe(0);
  const finished = text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as RunEvent)
    .find((event) => event.type === 'run_finished');
  if (finished?.type !== 'run_finished') throw new Error('no run_finished event');
  return finished.summary.runId;
}

function recorder(): {
  exporter: SpecExporter;
  calls: { specs: readonly TestSpec[]; baseUrl: string; outDir: string }[];
} {
  const calls: { specs: readonly TestSpec[]; baseUrl: string; outDir: string }[] = [];
  return {
    calls,
    exporter: (specs, options) => {
      calls.push({ specs, ...options });
      return Promise.resolve({
        files: specs.map((spec) => join(options.outDir, `${spec.slug}.spec.ts`)),
      });
    },
  };
}

describe('verdict export', () => {
  it('exports browser specs against the web entry in an API-first plan', async () => {
    const runId = await runOnce(true);
    const { exporter, calls } = recorder();
    const stdout = new PassThrough();
    let printed = '';
    stdout.on('data', (chunk: Buffer) => (printed += chunk.toString()));
    const out = join(dataDir, 'exported');
    const code = await exportCommand(
      { runId, latest: false, out, dataDir },
      { stdout, stderr: new PassThrough(), exportSpecs: exporter },
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.baseUrl).toBe('http://localhost:4100');
    expect(calls[0]?.outDir).toBe(out);
    expect(calls[0]?.specs.map((spec) => spec.slug)).toEqual(['smoke-about', 'smoke-home']);
    expect(printed).toContain('smoke-home.spec.ts');
  }, 30_000);

  it('exports the most recent run with --latest', async () => {
    await runOnce();
    const latest = await runOnce();
    const { exporter, calls } = recorder();
    const code = await exportCommand(
      { latest: true, out: join(dataDir, 'out'), dataDir },
      { stdout: new PassThrough(), stderr: new PassThrough(), exportSpecs: exporter },
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(latest).not.toBe('');
  }, 60_000);

  it('writes the share bundle from the CLI flag with either run selector', async () => {
    const runId = await runOnce();
    const { exporter, calls } = recorder();
    const destination = realpathSync.native(root);
    const previousExitCode = process.exitCode;
    try {
      for (const [selector, suffix] of [
        [runId, ''],
        ['--latest', '-1'],
      ] as const) {
        const program = new Command().exitOverride();
        registerExportCommand(program, exporter);
        await program.parseAsync(
          ['export', selector, '--share', '--out', destination, '--data-dir', dataDir],
          { from: 'user' },
        );
        expect(process.exitCode).toBe(0);
        const directory = join(destination, `verdict-report-${runId}${suffix}`);
        expect(readdirSync(directory).sort()).toEqual(['report.html', 'report.json']);
        const report = SharedReportSchema.parse(
          JSON.parse(readFileSync(join(directory, 'report.json'), 'utf8')),
        );
        expect(report.run.id).toBe(runId);
      }
    } finally {
      process.exitCode = previousExitCode;
    }
    expect(calls).toEqual([]);
  }, 30_000);

  it('refuses an unknown run, a missing selector and both selectors', async () => {
    await runOnce();
    const { exporter, calls } = recorder();
    const io = { stdout: new PassThrough(), stderr: new PassThrough(), exportSpecs: exporter };
    const out = join(dataDir, 'out');
    expect(await exportCommand({ runId: 'no-such-run', latest: false, out, dataDir }, io)).toBe(2);
    expect(await exportCommand({ latest: false, out, dataDir }, io)).toBe(2);
    expect(await exportCommand({ runId: 'x', latest: true, out, dataDir }, io)).toBe(2);
    expect(calls).toHaveLength(0);
  }, 30_000);

  it('reports an exporter failure as a run error', async () => {
    const runId = await runOnce();
    const stderr = new PassThrough();
    let text = '';
    stderr.on('data', (chunk: Buffer) => (text += chunk.toString()));
    const code = await exportCommand(
      { runId, latest: false, out: join(dataDir, 'out'), dataDir },
      {
        stdout: new PassThrough(),
        stderr,
        exportSpecs: () => Promise.reject(new Error('Export path escapes outDir')),
      },
    );
    expect(code).toBe(2);
    expect(text).toContain('Export path escapes outDir');
  }, 30_000);
});
