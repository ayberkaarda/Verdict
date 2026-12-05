import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Step, TestSpec } from '@verdict/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportSpecs } from '../../src/export/index.js';

// Phase 4 acceptance: an exported .spec.ts runs with the plain Playwright test runner against the
// vite-express fixture. Skipped when the fixture or the runner is not installed and built.

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const fixtureDir = path.join(repoRoot, 'fixtures', 'vite-express');
const apiJs = path.join(fixtureDir, 'api', 'dist', 'server.js');
const apiTs = path.join(fixtureDir, 'api', 'src', 'server.ts');
const webIndex = path.join(fixtureDir, 'web', 'dist', 'index.html');
const viteBin = path.join(fixtureDir, 'web', 'node_modules', 'vite', 'bin', 'vite.js');
const runnerCli = path.join(repoRoot, 'node_modules', '@playwright', 'test', 'cli.js');

const missing = [
  [existsSync(path.join(fixtureDir, 'api', 'node_modules', 'express')), 'fixture api deps'],
  [existsSync(apiJs) && statSync(apiJs).mtimeMs >= statSync(apiTs).mtimeMs, 'fixture api build'],
  [existsSync(webIndex), 'fixture web build'],
  [existsSync(viteBin), 'vite'],
  [existsSync(runnerCli), '@playwright/test'],
]
  .filter(([ok]) => !ok)
  .map(([, what]) => String(what));
if (missing.length > 0) {
  console.warn(`Skipping the exported spec fixture test: missing ${missing.join(', ')}`);
}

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

function startServer(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  ready: RegExp,
): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env, NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server did not start: ${output}`));
    }, 20_000);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      if (ready.test(output)) {
        clearTimeout(timer);
        resolve(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited with ${String(code)}: ${output}`));
    });
  });
}

function make(slug: string, category: TestSpec['category'], origin: TestSpec['origin']) {
  return (steps: Step[]): TestSpec => ({
    slug,
    title: slug,
    category,
    priority: 'p1',
    requiresAuth: false,
    origin,
    steps,
  });
}

const specs: TestSpec[] = [
  make(
    'smoke-home',
    'smoke',
    'smoke',
  )([
    { action: 'goto', path: '/' },
    { action: 'expect_document_status', min: 200, max: 299 },
    { action: 'expect_visible', target: { by: 'role', role: 'heading', name: 'Fixture Notes' } },
    { action: 'expect_no_page_errors', windowMs: 0 },
  ]),
  make(
    'llm-items-flow',
    'navigation',
    'llm',
  )([
    { action: 'goto', path: '/' },
    { action: 'click', target: { by: 'role', role: 'link', name: 'Items' } },
    { action: 'expect_url', pattern: '/items' },
    { action: 'expect_visible', target: { by: 'role', role: 'heading', name: 'Items' } },
    { action: 'expect_text', target: { by: 'role', role: 'listitem' }, text: 'Notebook' },
    { action: 'expect_no_page_errors', windowMs: 300 },
    { action: 'expect_no_server_errors', windowMs: 300 },
  ]),
  make('api-health', 'api', 'llm')([{ action: 'api_get', path: '/api/health', expectStatus: 200 }]),
  make(
    'bug-profile-page-error',
    'smoke',
    'llm',
  )([
    { action: 'goto', path: '/profile' },
    { action: 'expect_no_page_errors', windowMs: 500 },
  ]),
  make(
    'bug-report-server-error',
    'smoke',
    'llm',
  )([
    { action: 'goto', path: '/report' },
    { action: 'expect_no_server_errors', windowMs: 800 },
  ]),
];

let servers: ChildProcess[] = [];
let origin = '';
let outDir = '';
let files: string[] = [];
let skipped: { slug: string; reason: string }[] = [];

// The seeded schema mismatch: /api/catalog returns 200 with string prices. Its OpenAPI spec is
// bound to the API service and its response schema, which the plain runner cannot reproduce.
function catalogSpec(apiOrigin: string): TestSpec {
  return make(
    'api-catalog-schema',
    'api',
    'openapi',
  )([
    {
      action: 'api_get',
      path: '/api/catalog',
      expectStatus: 200,
      schemaRef: `${apiOrigin}#/paths/~1api~1catalog/get/responses/200`,
    },
  ]);
}

function runPlaywright(names: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [runnerCli, 'test', '--reporter=line', ...names], {
    cwd: outDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90_000,
    env: { ...process.env, NODE_OPTIONS: '', CI: '1' },
  });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

describe.skipIf(missing.length > 0)('exported specs against the vite-express fixture', () => {
  beforeAll(async () => {
    const apiPort = await freePort();
    const webPort = await freePort();
    origin = `http://127.0.0.1:${String(webPort)}`;
    const env = { API_PORT: String(apiPort), WEB_PORT: String(webPort) };
    servers = [await startServer([apiJs], path.join(fixtureDir, 'api'), env, /api listening/)];
    servers.push(
      await startServer([viteBin, 'preview'], path.join(fixtureDir, 'web'), env, /Local/),
    );
    // Inside the repository (outside node_modules, which Node refuses to type-strip) so that the exported files resolve @playwright/test.
    const base = path.join(repoRoot, 'packages', 'core', '.verdict-export-tests');
    await mkdir(base, { recursive: true });
    outDir = await mkdtemp(path.join(base, 'run-'));
    const apiOrigin = `http://127.0.0.1:${String(apiPort)}`;
    const result = await exportSpecs([...specs, catalogSpec(apiOrigin)], {
      baseUrl: origin,
      outDir,
    });
    files = result.files;
    skipped = result.skipped;
  }, 60_000);

  afterAll(async () => {
    for (const server of servers) server.kill();
    servers = [];
    if (outDir !== '') await rm(outDir, { recursive: true, force: true });
  });

  it('passes the smoke, flow and api specs with the plain runner', () => {
    const { status, output } = runPlaywright(['smoke-home', 'llm-items-flow', 'api-health']);
    expect(output).toContain('3 passed');
    expect(status).toBe(0);
  }, 120_000);

  it('fails a spec that targets the seeded page error', () => {
    const { status, output } = runPlaywright(['bug-profile-page-error']);
    expect(output).toContain('Expected no page errors');
    expect(status).not.toBe(0);
  }, 120_000);

  it('fails a spec that targets the seeded server error', () => {
    const { status, output } = runPlaywright(['bug-report-server-error']);
    expect(output).toContain('Expected no server errors');
    expect(status).not.toBe(0);
  }, 120_000);

  it('exports one file per spec plus the config', () => {
    expect(files.map((file) => path.basename(file))).toEqual([
      ...specs.map((s) => `${s.slug}.spec.ts`),
      'playwright.config.ts',
    ]);
  });

  it('refuses the schema-bound catalog spec instead of exporting a status-only check', () => {
    expect(skipped.map((entry) => entry.slug)).toEqual(['api-catalog-schema']);
    expect(skipped[0]?.reason).toMatch(/response schema/);
    expect(existsSync(path.join(outDir, 'api-catalog-schema.spec.ts'))).toBe(false);
  });
});
