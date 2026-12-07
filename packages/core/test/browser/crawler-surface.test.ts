// Surface capture (`captureSurface`): forms without values, same-origin query links, and
// session-ending links that are recorded but never navigated.
import { mkdtemp } from 'node:fs/promises';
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
import { createRedactor } from '../../src/security/index.js';
import { html, page, startServer, type TestServer } from './servers.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SECRET = 'sup3r-Secret-Value-77xQ';
const HIDDEN = 'csrf-hidden-value-4242';
const controller = new AbortController();
let app: TestServer;
let decoy: TestServer;
let pool: BrowserPool;
let dir: string;
let visited: string[];

async function run(captureSurface: boolean): Promise<CrawledPage[]> {
  const evidence = (await EvidenceWriter.open(dir)).scope(
    'runs',
    `surface-${String(captureSurface)}`,
  );
  const result = await crawl(pool, {
    startUrl: `${app.origin}/`,
    originSet: new OriginSet([app.origin]),
    maxDepth: 1,
    maxPages: 10,
    evidence,
    redactor: createRedactor({ dynamicSecrets: [SECRET] }),
    signal: new AbortController().signal,
    onPage: () => undefined,
    ...(captureSurface ? { captureSurface } : {}),
  });
  return result.pages;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'verdict-surface-'));
  visited = [];
  decoy = await startServer({
    '/': (_req, res) => {
      html(res, page('Decoy', ''));
    },
  });
  const many = Array.from(
    { length: 60 },
    (_, i) => `<a href="/q?n=${String(i)}">q${String(i)}</a>`,
  );
  const forms = Array.from(
    { length: 25 },
    (_, i) => `<form method="get" action="/f${String(i)}"><input name="a"></form>`,
  );
  const inputs = Array.from({ length: 40 }, (_, i) => `<input name="f${String(i)}">`).join('');
  app = await startServer({
    '/': (req, res) => {
      visited.push(req.url ?? '');
      html(
        res,
        page(
          'Home',
          `<a href="/search?q=${SECRET}&page=2&q=x#frag">s</a>
           <a href="/logout">Log out</a><a href="/about">about</a>
           <a href="${decoy.origin}/x?a=1">decoy</a>
           <form method="post" action="/login">
             <input name="user" type="text" value="${SECRET}">
             <input name="pass" type="password" value="${SECRET}">
             <input name="csrf" type="hidden" value="${HIDDEN}">
             <textarea name="bio">${SECRET}</textarea>
             <select name="role"><option value="a" selected>a</option></select>
             <input type="submit" value="Go">
           </form>
           <form action="/logout" method="post"><button>Sign out now</button></form>
           <form action="${decoy.origin}/steal" method="post"><input name="x"></form>
           <form action="/find"><input name="action" value="y"></form>`,
        ),
      );
    },
    '/about': (req, res) => {
      visited.push(req.url ?? '');
      html(
        res,
        page('About', `<form action="/big">${inputs}</form>` + many.join('') + forms.join('')),
      );
    },
    '/logout': (req, res) => {
      visited.push(req.url ?? '');
      html(res, page('Logout', ''));
    },
  });
  pool = await createBrowserPool({ workers: 2, headless: true, signal: controller.signal });
}, 120_000);

afterAll(async () => {
  controller.abort();
  await pool.close();
  await app.close();
  await decoy.close();
});

describe('crawler surface capture', () => {
  it('records nothing without the option', async () => {
    const pages = await run(false);
    for (const p of pages) {
      expect(p.forms).toBeUndefined();
      expect(p.queryLinks).toBeUndefined();
      expect(p.sessionLinks).toBeUndefined();
    }
  });

  it('captures forms, query links and session links, without values', async () => {
    visited.length = 0;
    const pages = await run(true);
    const home = pages.find((p) => p.index === 0);
    expect(home).toBeDefined();
    const forms = home?.forms ?? [];
    const login = forms.find((f) => f.action.endsWith('/login'));
    expect(login).toMatchObject({ method: 'POST', hasPassword: true });
    expect(login?.inputs).toEqual([
      { name: 'user', type: 'text' },
      { name: 'pass', type: 'password' },
      { name: 'csrf', type: 'hidden' },
      { name: 'bio', type: 'textarea' },
      { name: 'role', type: 'select' },
    ]);
    // Off-origin action dropped; the logout form is a session link, not a form.
    expect(forms.some((f) => f.action.includes('/steal'))).toBe(false);
    expect(forms.some((f) => f.action.endsWith('/logout'))).toBe(false);
    // A field named `action` does not shadow the form's action.
    expect(forms.find((f) => f.action.endsWith('/find'))?.method).toBe('GET');

    const links = home?.queryLinks ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]?.params).toEqual(['q', 'page']);
    expect(links[0]?.url).not.toContain(SECRET);

    const session = home?.sessionLinks ?? [];
    expect(session.map((s) => [s.via, s.method, s.label])).toEqual([
      ['form', 'POST', 'Sign out now'],
      ['link', 'GET', 'Log out'],
    ]);

    const everything = JSON.stringify(pages.map((p) => [p.forms, p.queryLinks, p.sessionLinks]));
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(HIDDEN);
    expect(visited.every((u) => !u.startsWith('/logout'))).toBe(true);
    expect(visited.length).toBeGreaterThan(0);
  });

  it('caps forms, inputs and query links per page', async () => {
    const pages = await run(true);
    const about = pages.find((p) => p.url.endsWith('/about'));
    expect(about?.forms).toHaveLength(20);
    expect(about?.queryLinks).toHaveLength(50);
    const big = pages.flatMap((p) => p.forms ?? []).find((f) => f.action.endsWith('/big'));
    expect(big?.inputs).toHaveLength(30);
  });
});
