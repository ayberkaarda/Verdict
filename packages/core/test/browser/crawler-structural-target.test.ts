// Header findings are keyed on the page's structural target, not on its redacted URL: an `.env`
// value equal to the app origin (APP_URL) must not erase the origin, while a secret in a path
// segment stays masked, segment by segment, so distinct pages keep distinct targets.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  crawl,
  createBrowserPool,
  EvidenceWriter,
  type BrowserPool,
  type CrawledPage,
} from '../../src/browser/index.js';
import { OriginSet } from '../../src/network/index.js';
import { scanSecurityHeaders } from '../../src/scanner/headers.js';
import { createRedactor } from '../../src/security/index.js';
import { html, page, startServer, type TestServer } from './servers.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PATH_SECRET = 'tok3n-Path-Segment-91fA';
const controller = new AbortController();
let app: TestServer;
let pool: BrowserPool;
let dir: string;
let pages: CrawledPage[];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'verdict-target-'));
  const evidence = (await EvidenceWriter.open(dir)).scope('runs', 'target-run');
  app = await startServer({
    '/': (_req, res) => {
      html(
        res,
        page(
          'Home',
          `<a href="/invite/${PATH_SECRET}">i</a><a href="/invite/x-${PATH_SECRET}">j</a><a href="/about">a</a>`,
        ),
      );
    },
    [`/invite/${PATH_SECRET}`]: (_req, res) => {
      html(res, page('Invite', ''));
    },
    [`/invite/x-${PATH_SECRET}`]: (_req, res) => {
      html(res, page('Invite 2', ''));
    },
    '/about': (_req, res) => {
      html(res, page('About', ''));
    },
  });
  pool = await createBrowserPool({ workers: 2, headless: true, signal: controller.signal });
  const result = await crawl(pool, {
    startUrl: `${app.origin}/`,
    originSet: new OriginSet([app.origin]),
    maxDepth: 1,
    maxPages: 10,
    evidence,
    // Both an `.env` value equal to the origin and one used in a route.
    redactor: createRedactor({ dynamicSecrets: [app.origin, PATH_SECRET] }),
    signal: new AbortController().signal,
    onPage: () => undefined,
  });
  pages = result.pages;
}, 120_000);

afterAll(async () => {
  controller.abort();
  await pool.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

describe('crawler structural targets', () => {
  it('keeps the app origin and masks secret path segments one by one', () => {
    expect(pages).toHaveLength(4);
    // The redacted URLs lost the origin entirely.
    for (const crawled of pages) expect(crawled.url).not.toContain(app.origin);
    const targets = pages.map((crawled) => crawled.documentTarget ?? '');
    expect(targets).toEqual(expect.arrayContaining([`${app.origin}/`, `${app.origin}/about`]));
    const invites = targets.filter((target) => target.startsWith(`${app.origin}/invite/`));
    expect(invites).toHaveLength(2);
    expect(new Set(invites).size).toBe(2);
    for (const target of invites) {
      expect(target).toMatch(/\/invite\/\[REDACTED:[0-9a-f]{16}\]$/);
      expect(target).not.toContain(PATH_SECRET);
      expect(target).not.toContain(PATH_SECRET.slice(0, 8));
    }
  });

  it('lets the header rules key their findings on the origin', () => {
    const result = scanSecurityHeaders(pages);
    expect(result.pagesChecked).toBe(4);
    const csp = result.candidates.find((candidate) => candidate.ruleId === 'headers.missing-csp');
    expect(csp?.target).toBe(`${app.origin}/`);
    expect(JSON.stringify(result.candidates)).not.toContain(PATH_SECRET);
  });
});
