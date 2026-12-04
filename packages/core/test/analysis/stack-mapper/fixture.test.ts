import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { EvidenceItem, FailedResult } from '../../../src/analysis/failure-types.js';
import { StackMapper } from '../../../src/analysis/stack-mapper.js';
import { OriginSet } from '../../../src/network/origin-set.js';
import { PathPolicy } from '../../../src/policy/path-policy.js';
import { LineRingBuffer } from '../../../src/process/ring-buffer.js';
import { createRedactor } from '../../../src/security/redactor.js';

// Phase 3 acceptance (SPEC §8.3) against the vite-express fixture's API: /api/report throws and
// its error handler logs the stack to stderr; /api/stats answers 500 and logs nothing. The first
// must map to the throwing line of api/src/server.ts, the second must stay `unknown`.

const fixture = fileURLToPath(new URL('../../../../../fixtures/vite-express', import.meta.url));
const apiDir = path.join(fixture, 'api');
const serverTs = path.join(apiDir, 'src', 'server.ts');
const serverJs = path.join(apiDir, 'dist', 'server.js');
const logDir = fileURLToPath(new URL('../../../../../.orchestra/logs', import.meta.url));

function isBuilt(): boolean {
  return (
    existsSync(path.join(apiDir, 'node_modules', 'express')) &&
    existsSync(serverJs) &&
    existsSync(`${serverJs}.map`) &&
    statSync(serverJs).mtimeMs >= statSync(serverTs).mtimeMs
  );
}

/** Builds the fixture when needed; returns why the test must be skipped, or `null`. */
function prepareFixture(): string | null {
  if (isBuilt()) return null;
  const shell = process.platform === 'win32';
  const output: string[] = [];
  for (const args of [['install', '--frozen-lockfile'], ['build']]) {
    const run = spawnSync('pnpm', args, {
      cwd: fixture,
      shell,
      encoding: 'utf8',
      timeout: 300_000,
    });
    output.push(`$ pnpm ${args.join(' ')}\n${run.stdout}${run.stderr}`);
    if (run.status !== 0) {
      try {
        mkdirSync(logDir, { recursive: true });
        writeFileSync(path.join(logDir, 'stack-mapper-fixture-build.log'), output.join('\n'));
      } catch {
        // Logging is best effort.
      }
      return `fixture build failed (pnpm ${args.join(' ')} exited with ${String(run.status)})`;
    }
  }
  return isBuilt() ? null : 'fixture build did not produce api/dist/server.js with its map';
}

const skipReason = prepareFixture();
if (skipReason !== null) console.warn(`Skipping the vite-express StackMapper test: ${skipReason}`);

const throwLine =
  readFileSync(serverTs, 'utf8')
    .split(/\r?\n/)
    .findIndex((line) => line.includes("throw new Error('report generation failed')")) + 1;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

interface RunningApi {
  readonly child: ChildProcess;
  readonly buffer: LineRingBuffer;
  readonly origin: string;
}

let running: RunningApi | null = null;

afterEach(() => {
  running?.child.kill();
  running = null;
});

async function startApi(enableSourceMaps: boolean): Promise<RunningApi> {
  const port = await freePort();
  const buffer = new LineRingBuffer(createRedactor({}));
  const args = enableSourceMaps ? ['--enable-source-maps', serverJs] : [serverJs];
  const child = spawn(process.execPath, args, {
    cwd: apiDir,
    env: { ...process.env, API_PORT: String(port), NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer.write('stdout', chunk);
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    buffer.write('stderr', chunk);
  });
  running = { child, buffer, origin: `http://127.0.0.1:${String(port)}` };
  await waitFor(() => buffer.lines().some((l) => l.line.includes('api listening')), 'api start');
  return running;
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function failingReportStep(api: RunningApi): Promise<FailedResult> {
  const started = new Date().toISOString();
  const report = await fetch(`${api.origin}/api/report`);
  const stats = await fetch(`${api.origin}/api/stats`);
  expect([report.status, stats.status]).toEqual([500, 500]);
  // The handler logs the message line and the frames in one write; wait for the frames.
  await waitFor(
    () =>
      api.buffer.lines().filter((l) => l.stream === 'stderr' && /^\s+at /.test(l.line)).length >= 2,
    'the logged stack',
  );
  const evidence: EvidenceItem[] = [
    {
      id: 'net#1',
      kind: 'http_response',
      text: `GET ${api.origin}/api/report -> 500`,
      url: `${api.origin}/api/report`,
      status: 500,
    },
    {
      id: 'net#2',
      kind: 'http_response',
      text: `GET ${api.origin}/api/stats -> 500`,
      url: `${api.origin}/api/stats`,
      status: 500,
    },
  ];
  return {
    resultId: 'r1',
    specId: 'smoke-report',
    specTitle: 'Report page loads without server errors',
    failedStepIndex: 0,
    failedStepAction: 'goto',
    errorMessage: 'expect_no_server_errors failed',
    urlPath: '/report',
    evidence,
    stepStartedAt: started,
    stepEndedAt: new Date().toISOString(),
  };
}

async function locate(api: RunningApi, result: FailedResult) {
  const policy = await PathPolicy.create(fixture);
  const origins = new OriginSet([api.origin]);
  const mapper = new StackMapper({
    pathPolicy: policy,
    origins,
    http: {
      get: () => {
        throw new Error('server stacks must not use HTTP');
      },
    },
    redact: (text) => createRedactor({}).redact(text),
  });
  return mapper.locate(result, [{ name: 'api', origins: [api.origin], lines: api.buffer.lines() }]);
}

describe.skipIf(skipReason !== null)('StackMapper on fixtures/vite-express', () => {
  it('finds the throwing line in the fixture source', () => {
    expect(throwLine).toBeGreaterThan(0);
  });

  it.each([
    ['with --enable-source-maps', true, 'server-stack'],
    [
      'without --enable-source-maps (dist frames mapped through the .map file)',
      false,
      'server-source-map',
    ],
  ] as const)(
    'maps the logged 500 to api/src/server.ts %s and the silent 500 to unknown',
    async (_label, maps, via) => {
      const api = await startApi(maps);
      const result = await locate(api, await failingReportStep(api));

      expect(result.location).toBe('mapped');
      expect(result.locations[0]).toMatchObject({
        file: 'api/src/server.ts',
        line: throwLine,
        via,
        source: 'server',
        evidenceId: 'stack#1',
      });
      expect(result.locations[0]?.column).toBeGreaterThan(0);
      // Express frames live in node_modules and are not candidate locations.
      expect(result.locations.every((l) => l.file === 'api/src/server.ts')).toBe(true);
      expect(result.serverErrors).toEqual([
        expect.objectContaining({
          evidenceId: 'net#1',
          outcome: 'located',
          correlation: 'request-line',
        }),
        { evidenceId: 'net#2', outcome: 'unknown', reason: 'no_correlated_stack' },
      ]);
      expect(result.excerpts[0]?.text).toContain("throw new Error('report generation failed')");
    },
    30_000,
  );
});
