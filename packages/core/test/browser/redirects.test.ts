import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TestSpecSchema, type StepInput, type TestSpec } from '@verdict/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  crawl,
  createBrowserPool,
  runSpec,
  type BrowserPool,
  type CrawledPage,
  type CrawlResult,
  type RunSpecOptions,
  EvidenceWriter,
} from '../../src/browser/index.js';
import { OriginSet } from '../../src/network/index.js';
import { createRedactor } from '../../src/security/index.js';
import { html, page, startServer, type Routes, type TestServer } from './servers.js';

// Launches Chromium; CI runners need more than the 5 s default.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// The network policy aborts a browser-followed navigation redirect at its first hop; the crawler
// and the SpecRunner follow it themselves so every hop is checked (SPEC §4.4).

const redactor = createRedactor({ dynamicSecrets: [] });
const poolController = new AbortController();
let app: TestServer;
let other: TestServer;
let foreign: TestServer;
let pool: BrowserPool;
let evidenceDir: string;
let evidence: EvidenceWriter;
let result: CrawlResult;

function redirect(location: () => string): Routes[string] {
  return (_req, res) => {
    res.writeHead(302, { location: location() });
    res.end();
  };
}

function byRequested(path: string): CrawledPage {
  const found = result.pages.find((p) => new URL(p.requestedUrl).pathname === path);
  if (!found) throw new Error(`no page requested at ${path}`);
  return found;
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

function options(): RunSpecOptions {
  return {
    baseUrl: app.origin,
    originSet: new OriginSet([app.origin, other.origin]),
    evidence,
    redactor,
    signal: new AbortController().signal,
    actionTimeoutMs: 5000,
    testTimeoutMs: 30_000,
  };
}

beforeAll(async () => {
  evidenceDir = await mkdtemp(join(tmpdir(), 'verdict-redirects-'));
  evidence = (await EvidenceWriter.open(evidenceDir)).scope('runs', 'test-run');
  foreign = await startServer({
    '/landing': (_req, res) => {
      html(res, page('Foreign', '<p>not the app</p>'));
    },
  });
  other = await startServer({
    '/api-home': (_req, res) => {
      html(res, page('Other service', '<p>second OriginSet origin</p>'));
    },
  });
  app = await startServer({
    '/start': redirect(() => '/home'),
    '/home': (_req, res) => {
      html(
        res,
        page('Home', '<a href="/chain">chain</a><a href="/away">away</a><a href="/sibling">s</a>'),
      );
    },
    '/chain': redirect(() => '/chain-2'),
    '/chain-2': redirect(() => '/target'),
    '/target': (_req, res) => {
      html(res, page('Target', '<p>arrived</p>'));
    },
    '/sibling': redirect(() => `${other.origin}/api-home`),
    '/away': redirect(() => `${foreign.origin}/landing`),
  });
  pool = await createBrowserPool({ workers: 2, headless: true, signal: poolController.signal });
  result = await crawl(pool, {
    startUrl: `${app.origin}/start`,
    originSet: new OriginSet([app.origin, other.origin]),
    maxDepth: 2,
    maxPages: 40,
    evidence,
    redactor,
    signal: new AbortController().signal,
    onPage: () => undefined,
  });
}, 120_000);

afterAll(async () => {
  poolController.abort();
  await pool.close();
  await Promise.all([app.close(), other.close(), foreign.close()]);
  await rm(evidenceDir, { recursive: true, force: true });
});

describe('crawl through redirects', () => {
  it('loads a start page that redirects within the app', () => {
    const start = byRequested('/start');
    expect(start.navigationError).toBeNull();
    expect(new URL(start.url).pathname).toBe('/home');
    expect(start.status).toBe(200);
    expect(start.title).toBe('Home');
    expect(start.axe.status).toBe('ok');
  });

  it('follows a chain of same-origin redirects, checking every hop', () => {
    const chain = byRequested('/chain');
    expect(chain.navigationError).toBeNull();
    expect(new URL(chain.url).pathname).toBe('/target');
    expect(chain.status).toBe(200);
    expect(app.paths).toEqual(expect.arrayContaining(['/chain', '/chain-2', '/target']));
  });

  it('follows a redirect to another OriginSet origin', () => {
    const sibling = byRequested('/sibling');
    expect(sibling.navigationError).toBeNull();
    expect(sibling.url).toBe(`${other.origin}/api-home`);
    expect(sibling.status).toBe(200);
  });

  it('blocks and reports a redirect to a foreign origin', () => {
    const away = byRequested('/away');
    expect(away.status).toBeNull();
    expect(away.navigationError).toContain(`${foreign.origin}/landing`);
    expect(away.navigationError).toMatch(/outside the OriginSet/);
    expect(away.blocked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: 'redirect_not_allowed',
          redirectTo: `${foreign.origin}/landing`,
        }),
      ]),
    );
    expect(foreign.paths).toEqual([]);
  });
});

describe('runSpec through redirects', () => {
  it('passes a goto whose page redirects within the OriginSet', async () => {
    const outcome = await runSpec(
      pool,
      spec('redirect-inside', [
        { action: 'goto', path: '/chain' },
        { action: 'expect_document_status', min: 200, max: 399 },
      ]),
      options(),
    );
    expect(outcome.errorMessage).toBeNull();
    expect(outcome.status).toBe('passed');
    expect(outcome.finalUrl).toBe(`${app.origin}/target`);
    expect(outcome.documentStatus).toBe(200);
  }, 30_000);

  it('fails a goto that redirects to a foreign origin and reports the block', async () => {
    const outcome = await runSpec(
      pool,
      spec('redirect-away', [{ action: 'goto', path: '/away' }]),
      options(),
    );
    expect(outcome.status).toBe('failed');
    expect(outcome.failedStepIndex).toBe(0);
    expect(outcome.errorMessage).toContain(`${foreign.origin}/landing`);
    expect(outcome.errorMessage).toMatch(/outside the OriginSet/);
    expect(outcome.blocked).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: 'redirect_not_allowed' })]),
    );
    expect(foreign.paths).toEqual([]);
  }, 30_000);
});
