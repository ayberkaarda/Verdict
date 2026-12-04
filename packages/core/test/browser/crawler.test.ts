import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  crawl,
  crawlKey,
  createBrowserPool,
  SCREENSHOT_MASK_COLOR,
  type BrowserPool,
  type CrawledPage,
  type CrawlResult,
  EvidenceWriter,
} from '../../src/browser/index.js';
import { OriginSet } from '../../src/network/index.js';
import { createRedactor } from '../../src/security/index.js';
import { SECRET, startSeededApp, type SeededApp } from './app.js';
import { html, page, startServer, type TestServer } from './servers.js';

// Launches Chromium; CI runners need more than the 5 s default.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Real headless Chromium against loopback servers.

const redactor = createRedactor({ dynamicSecrets: [SECRET] });
const controller = new AbortController();
let seeded: SeededApp;
let many: TestServer;
let pool: BrowserPool;
let decoder: Browser;
let evidenceDir: string;
let evidence: EvidenceWriter;
let result: CrawlResult;
const reported: CrawledPage[] = [];

function byPath(path: string): CrawledPage {
  const found = result.pages.find((p) => new URL(p.url).pathname === path);
  if (!found) throw new Error(`no page ${path}`);
  return found;
}

beforeAll(async () => {
  evidenceDir = await mkdtemp(join(tmpdir(), 'verdict-crawl-'));
  evidence = (await EvidenceWriter.open(evidenceDir)).scope('runs', 'test-run');
  seeded = await startSeededApp();
  const links = Array.from({ length: 30 }, (_, i) => `<a href="/p/${String(i)}">p${String(i)}</a>`);
  many = await startServer({
    '/': (_req, res) => {
      html(res, page('Many', links.join('')));
    },
  });
  pool = await createBrowserPool({ workers: 3, headless: true, signal: controller.signal });
  decoder = await chromium.launch({ headless: true });
  const { app, deadOrigin } = seeded;
  result = await crawl(pool, {
    startUrl: `${app.origin}/`,
    originSet: new OriginSet([app.origin, deadOrigin]),
    maxDepth: 2,
    maxPages: 40,
    evidence,
    redactor,
    signal: new AbortController().signal,
    onPage: (crawled) => reported.push(crawled),
  });
}, 120_000);

afterAll(async () => {
  controller.abort();
  await pool.close();
  await decoder.close();
  await seeded.close();
  await many.close();
  await rm(evidenceDir, { recursive: true, force: true });
});

type Box = { x: number; y: number; width: number; height: number } | null;

/** The colour of the screenshot `image` at the centre of the element `locate` finds on `path`. */
async function pixelAt(
  image: Buffer,
  path: string,
  locate: (probe: Page) => Promise<Box>,
): Promise<number[]> {
  const context = await decoder.newContext();
  try {
    const probe = await context.newPage();
    await probe.goto(`${seeded.app.origin}${path}`);
    const box = await locate(probe);
    expect(box).not.toBeNull();
    const x = Math.round((box?.x ?? 0) + (box?.width ?? 0) / 2);
    const y = Math.round((box?.y ?? 0) + (box?.height ?? 0) / 2);
    const src = `data:image/jpeg;base64,${image.toString('base64')}`;
    await probe.setContent('<canvas id="c" width="1280" height="720"></canvas>');
    return await probe.evaluate<number[]>(
      `new Promise((resolve) => { const img = new Image(); img.onload = () => {
        const ctx = document.getElementById('c').getContext('2d'); ctx.drawImage(img, 0, 0);
        resolve(Array.from(ctx.getImageData(${String(x)}, ${String(y)}, 1, 1).data.slice(0, 3)));
      }; img.src = '${src}'; })`,
    );
  } finally {
    await context.close();
  }
}

function expectMagenta(rgb: number[]): void {
  const [r = 0, g = 0, b = 0] = rgb;
  expect(r).toBeGreaterThan(200);
  expect(g).toBeLessThan(80);
  expect(b).toBeGreaterThan(200);
}

describe('crawl', () => {
  it('walks same-origin links breadth-first up to depth 2', () => {
    const paths = result.pages.map((p) => new URL(p.url).pathname);
    expect(paths[0]).toBe('/');
    expect(new Set(paths)).toEqual(
      new Set([
        '/',
        '/d1',
        '/d2',
        '/throws',
        '/console',
        '/calls-500',
        '/refused',
        '/axe-bad',
        '/login',
      ]),
    );
    expect(byPath('/d1').depth).toBe(1);
    expect(byPath('/d2').depth).toBe(2);
    expect(seeded.app.paths).not.toContain('/d3');
    expect(seeded.app.paths).not.toContain('/logout');
    expect(seeded.app.paths).not.toContain('/report.pdf');
    expect(seeded.foreign.paths).toEqual([]);
    expect(reported).toHaveLength(result.pages.length);
    expect(result.cancelled).toBe(false);
  });

  it('records main-document status and blocked foreign requests', () => {
    const home = byPath('/');
    expect(home.status).toBe(200);
    expect(home.title).toBe('Home');
    expect(home.blocked.map((b) => b.reason)).toContain('origin_not_allowed');
    // A policy block is reported as blocked, not as a transport failure.
    expect(home.failedRequests).toEqual([]);
  });

  it('keeps page errors apart from console errors', () => {
    const throws = byPath('/throws');
    expect(throws.pageErrors).toHaveLength(1);
    expect(throws.consoleErrors).toHaveLength(0);
    const logged = byPath('/console');
    expect(logged.consoleErrors).toHaveLength(1);
    expect(logged.pageErrors).toHaveLength(0);
  });

  it('reports a 500 as an HTTP error, not a transport failure', () => {
    const calls = byPath('/calls-500');
    expect(calls.httpErrors.map((e) => [new URL(e.url).pathname, e.status])).toEqual([
      ['/api/fail', 500],
    ]);
    expect(calls.failedRequests).toEqual([]);
    // The browser's own "Failed to load resource" log line is not a console.error call.
    expect(calls.consoleErrors).toEqual([]);
    const refused = byPath('/refused');
    expect(refused.failedRequests.length).toBeGreaterThan(0);
    expect(refused.httpErrors).toEqual([]);
  });

  it('captures axe violations by impact', () => {
    const axe = byPath('/axe-bad').axe;
    expect(axe.scanSucceeded).toBe(true);
    const rules = axe.violations.map((v) => v.ruleId);
    expect(rules).toContain('image-alt');
    expect(rules).toContain('html-has-lang');
    expect(axe.byImpact.critical + axe.byImpact.serious).toBeGreaterThan(0);
  });

  it('collects vitals as numbers or null', () => {
    for (const crawled of result.pages) {
      for (const value of Object.values(crawled.vitals)) {
        expect(value === null || (typeof value === 'number' && value >= 0)).toBe(true);
      }
    }
    expect(byPath('/').vitals.ttfbMs).not.toBeNull();
  });

  it('never stores the seeded secret', () => {
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  // Launches Chromium; CI runners need more than the 5 s default.
  it('masks the password field in the screenshot', async () => {
    const shot = byPath('/login').screenshotPath;
    expect(shot).not.toBeNull();
    const rgb = await pixelAt(await readFile(shot ?? ''), '/login', (probe) =>
      probe.locator('#pw').boundingBox(),
    );
    expect(SCREENSHOT_MASK_COLOR).toBe('#FF00FF');
    expectMagenta(rgb);
  }, 60_000);

  it('masks sensitive fields inside child frames too', async () => {
    const framed = await crawl(pool, {
      startUrl: `${seeded.app.origin}/framed-login`,
      originSet: new OriginSet([seeded.app.origin]),
      maxDepth: 0,
      maxPages: 1,
      // Its own run folder: page 000 of the main crawl already exists.
      evidence: evidence.scope('framed'),
      redactor,
      signal: new AbortController().signal,
      onPage: () => undefined,
    });
    const shot = framed.pages[0]?.screenshotPath ?? null;
    expect(shot).not.toBeNull();
    const rgb = await pixelAt(await readFile(shot ?? ''), '/framed-login', (probe) =>
      probe.frameLocator('iframe').locator('#pw').boundingBox(),
    );
    expectMagenta(rgb);
  }, 60_000);

  it('stops at maxPages', async () => {
    const limited = await crawl(pool, {
      startUrl: many.origin,
      originSet: new OriginSet([many.origin]),
      maxDepth: 2,
      maxPages: 5,
      evidence,
      redactor,
      signal: new AbortController().signal,
      onPage: () => undefined,
    });
    expect(limited.pages).toHaveLength(5);
    expect(limited.skippedByLimit).toBe(26);
  }, 60_000);

  it('cancels within 2 s', async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = crawl(pool, {
      startUrl: `${seeded.app.origin}/slow`,
      originSet: new OriginSet([seeded.app.origin]),
      maxDepth: 2,
      maxPages: 40,
      evidence,
      redactor,
      signal: abort.signal,
      onPage: () => undefined,
    });
    setTimeout(() => {
      abort.abort();
    }, 300);
    const cancelled = await pending;
    expect(cancelled.cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  }, 10_000);
});

describe('crawlKey', () => {
  it('keeps same-origin pages and drops fragments', () => {
    const origin = 'http://127.0.0.1:3000';
    expect(crawlKey('http://127.0.0.1:3000/a#x', origin)).toBe('http://127.0.0.1:3000/a');
    expect(crawlKey('http://127.0.0.1:3001/a', origin)).toBeNull();
    expect(crawlKey('http://127.0.0.1:3000/a.png', origin)).toBeNull();
    expect(crawlKey('http://127.0.0.1:3000/logout', origin)).toBeNull();
    expect(crawlKey('mailto:x@example.test', origin)).toBeNull();
  });
});
