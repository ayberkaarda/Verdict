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
import { frameAncestorsState } from '../../src/browser/crawler.js';
import { OriginSet } from '../../src/network/index.js';
import { createRedactor } from '../../src/security/index.js';
import { html, page, startServer, type TestServer } from './servers.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SECRET = 'verdict-header-secret-4d2e8c';
const controller = new AbortController();
let app: TestServer;
let pool: BrowserPool;
let dir: string;
let pages: CrawledPage[];

function find(path: string): CrawledPage {
  const found = pages.find((p) => new URL(p.requestedUrl).pathname === path);
  if (!found) throw new Error(`no page ${path}`);
  return found;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'verdict-hdr-'));
  const evidence = (await EvidenceWriter.open(dir)).scope('runs', 'hdr-run');
  app = await startServer({
    '/': (_req, res) => {
      html(res, page('Home', '<a href="/secured">s</a><a href="/missing">m</a>'));
    },
    '/secured': (_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'self'; report-uri /r?k=${SECRET}`,
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'access-control-allow-origin': '*',
        'access-control-allow-credentials': 'true',
        'set-cookie': 'sid=abc',
        'x-long': 'z',
      });
      res.end(page('Secured', ''));
    },
    '/missing': (_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        // The frame-ancestors directive sits past the 512-character cap.
        'content-security-policy': `default-src ${'a'.repeat(900)}; frame-ancestors 'none'`,
      });
      res.end(page('Missing', ''));
    },
  });
  pool = await createBrowserPool({ workers: 2, headless: true, signal: controller.signal });
  const result = await crawl(pool, {
    startUrl: `${app.origin}/`,
    originSet: new OriginSet([app.origin]),
    maxDepth: 1,
    maxPages: 10,
    evidence,
    redactor: createRedactor({ dynamicSecrets: [SECRET] }),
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

describe('crawler document headers', () => {
  it('captures only the allowlisted headers', () => {
    const headers = find('/secured').documentHeaders;
    expect(headers).toMatchObject({
      xFrameOptions: 'DENY',
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'no-referrer',
      strictTransportSecurity: null,
      accessControlAllowOrigin: '*',
      accessControlAllowCredentials: 'true',
      frameAncestors: false,
    });
    expect(Object.keys(headers ?? {})).toHaveLength(8);
    expect(JSON.stringify(headers)).not.toContain('sid=abc');
  });

  it('redacts run secrets in values', () => {
    const csp = find('/secured').documentHeaders?.contentSecurityPolicy ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).not.toContain('worker-src');
    expect(csp).not.toContain(SECRET);
  });

  it('caps values at 512 characters', () => {
    const csp = find('/missing').documentHeaders?.contentSecurityPolicy ?? '';
    expect(csp.length).toBe(512);
  });

  it('decides frame-ancestors on the full CSP before capping', () => {
    const headers = find('/missing').documentHeaders;
    expect(headers?.contentSecurityPolicy).not.toContain('frame-ancestors');
    expect(headers?.frameAncestors).toBe(true);
    expect(find('/').documentHeaders?.frameAncestors).toBe(false);
  });

  it('leaves absent headers null', () => {
    expect(find('/').documentHeaders?.contentSecurityPolicy).toBeNull();
  });
});

describe('frameAncestorsState', () => {
  it('treats only restrictive directives as protection', () => {
    expect(frameAncestorsState(undefined)).toBe('absent');
    expect(frameAncestorsState("default-src 'self'")).toBe('absent');
    expect(frameAncestorsState("frame-ancestors 'none'")).toBe('restrictive');
    expect(frameAncestorsState("a b; Frame-Ancestors 'self' https://x.test")).toBe('restrictive');
    expect(frameAncestorsState('frame-ancestors *.example.com')).toBe('restrictive');
    expect(frameAncestorsState('frame-ancestors *')).toBe('permissive');
    expect(frameAncestorsState("frame-ancestors 'self' https:")).toBe('permissive');
    expect(frameAncestorsState('frame-ancestors data:')).toBe('permissive');
    // Every policy is enforced, so one restrictive policy restricts framing.
    expect(frameAncestorsState("frame-ancestors *, frame-ancestors 'none'")).toBe('restrictive');
  });
});
