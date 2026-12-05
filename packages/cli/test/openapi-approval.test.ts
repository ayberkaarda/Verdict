// `verdict run --attach` against a service with an OpenAPI document and no stored approval: a
// non-interactive run calls nothing and says how to approve; `--approve-openapi` approves the
// named GET operations (stored), `--approve-openapi-all-parameterless` the pre-checked ones; a
// TTY shows the checklist and asks. `verdict export` is registered on the program.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TestSpec } from '@verdict/shared';
import { createProgram, runCommand, type RunStages } from '@verdict/cli';

type BrowserStage = RunStages['browser'];
type CrawledPage = Parameters<BrowserStage['buildSmokeSpecs']>[0][number];
type BrowserPool = Awaited<ReturnType<BrowserStage['createBrowserPool']>>;

const DOCUMENT = {
  openapi: '3.0.3',
  info: { title: 'x', version: '1' },
  paths: {
    '/api/health': {
      get: {
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    },
    '/api/items/{id}': {
      get: {
        parameters: [{ name: 'id', in: 'path', required: true, example: 1 }],
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    },
  },
};

let server: Server;
let origin: string;
let calls: string[];
let dataDir: string;

beforeEach(async () => {
  calls = [];
  dataDir = mkdtempSync(join(tmpdir(), 'verdict-cli-openapi-'));
  server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname;
    if (path.startsWith('/api/')) calls.push(`${request.method ?? 'GET'} ${path}`);
    response.writeHead(path === '/openapi.json' || path.startsWith('/api/') ? 200 : 404, {
      'content-type': 'application/json',
    });
    response.end(path === '/openapi.json' ? JSON.stringify(DOCUMENT) : '{"ok":true}');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  rmSync(dataDir, { recursive: true, force: true });
});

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

function stages(): RunStages {
  const pool = {
    workers: 1,
    closed: false,
    close: () => Promise.resolve(),
  } as unknown as BrowserPool;
  return {
    discover: () => Promise.reject(new Error('not used')),
    createApp: () => {
      throw new Error('not used');
    },
    checkReachable: () => Promise.resolve({ ok: true, status: 200 }),
    browser: {
      createBrowserPool: () => Promise.resolve(pool),
      crawl(_pool, crawlOptions) {
        const pages = [page(crawlOptions.startUrl)];
        for (const crawled of pages) crawlOptions.onPage(crawled);
        return Promise.resolve({ pages, cancelled: false, skippedByLimit: 0, durationMs: 1 });
      },
      buildSmokeSpecs: (pages) =>
        pages.map((): TestSpec => ({
          slug: 'smoke-home',
          title: 'Smoke: /',
          category: 'smoke',
          priority: 'p1',
          requiresAuth: false,
          origin: 'smoke',
          steps: [{ action: 'goto', path: '/' }],
        })),
      // Slow enough that an interactive answer arrives while browser work is still running.
      runSpec: async (_pool, spec) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return {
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
        };
      },
    },
  };
}

async function run(
  flags: { approveOpenApi?: string[]; approveOpenApiParameterless?: boolean },
  ask?: (question: string) => Promise<string>,
): Promise<{ code: number; stderr: string }> {
  const stderr = new PassThrough();
  let text = '';
  stderr.on('data', (chunk: Buffer) => (text += chunk.toString()));
  const code = await runCommand(
    {
      attach: `${origin}/`,
      mode: 'quick',
      json: true,
      trustWorkspace: false,
      yes: false,
      allowNonLoopback: false,
      noLlm: true,
      dataDir,
      ...flags,
    },
    { stdout: new PassThrough(), stderr, ask, engine: { stages: stages() } },
  );
  return { code, stderr: text };
}

describe('verdict run: OpenAPI approval', () => {
  it('calls nothing without approval in a non-interactive run and says how to approve', async () => {
    const { code, stderr } = await run({});
    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(stderr).toContain('--approve-openapi');
  }, 30_000);

  it('approves the named operations with --approve-openapi and stores them', async () => {
    const first = await run({ approveOpenApi: ['GET /api/items/{id}'] });
    expect(first.code).toBe(0);
    expect(calls).toEqual(['GET /api/items/1']);
    // Stored: the next non-interactive run uses it without flags.
    calls = [];
    const second = await run({});
    expect(second.stderr).not.toContain('--approve-openapi');
    expect(calls).toEqual(['GET /api/items/1']);
  }, 30_000);

  it('approves the pre-checked operations with --approve-openapi-all-parameterless', async () => {
    await run({ approveOpenApiParameterless: true });
    expect(calls).toEqual(['GET /api/health']);
  }, 30_000);

  it('shows the checklist in a TTY and asks about the pre-checked operations', async () => {
    const questions: string[] = [];
    const { stderr } = await run({}, (question) => {
      questions.push(question);
      return Promise.resolve('y');
    });
    expect(stderr).toContain('[x] GET /api/health');
    expect(stderr).toContain('[ ] GET /api/items/{id}');
    expect(questions.some((question) => question.includes('pre-checked'))).toBe(true);
    expect(calls).toEqual(['GET /api/health']);
  }, 30_000);
});

describe('verdict export registration', () => {
  it('is a command of the program', () => {
    const names = createProgram().commands.map((command) => command.name());
    expect(names).toContain('export');
    expect(names).toContain('mcp');
  });
});
