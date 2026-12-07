import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBrowserPool, type BrowserPool } from '../../src/browser/pool.js';
import { withoutSpeculationRules } from '../../src/network/document-hardening.js';
import { OriginSet } from '../../src/network/index.js';
import { startServer, type TestServer } from './servers.js';

// SPEC §11.2: no browser request reaches a destination outside the OriginSet. Chromium runs
// speculation-rules prefetch and prerender in its own network stack, past the route handlers; a
// recording server on another loopback port (same site, outside the OriginSet) must see nothing,
// whichever way a page declares the rules.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: TestServer;
let decoy: http.Server;
const decoyRequests: string[] = [];
let decoyConnections = 0;
let pool: BrowserPool;
const controller = new AbortController();

const decoyUrl = (path: string): string =>
  `http://127.0.0.1:${String((decoy.address() as AddressInfo).port)}${path}`;

const rules = (tag: string): string =>
  JSON.stringify({
    prefetch: [{ source: 'list', urls: [decoyUrl(`/prefetch-${tag}`)] }],
    prerender: [{ source: 'list', urls: [decoyUrl(`/prerender-${tag}`)] }],
  });

/** An inline script that also marks that ordinary scripts still run. */
const script = (body: string): string => `<script>${body}
window.ran = true;</script>`;

function page(path: string): string {
  switch (path) {
    case '/inline':
      return `<script type="speculationrules">${rules('inline')}</script>`;
    case '/encoded':
      return `<script TYPE = " speculation&#x72;ules ">${rules('encoded')}</script>`;
    case '/dyn-type':
      return script(`const a = document.createElement('script');
        a.type = 'speculationrules';
        a.textContent = ${JSON.stringify(rules('type-setter'))};
        document.head.append(a);`);
    case '/dyn-late':
      return script(`const c = document.createElement('script');
        document.body.appendChild(c);
        c.setAttribute('type', 'speculationrules');
        c.appendChild(document.createTextNode(${JSON.stringify(rules('late-type'))}));`);
    case '/dyn-type-late':
      return script(`const b = document.createElement('script');
        document.body.append(b);
        b.type = 'speculationrules';
        b.appendChild(document.createTextNode(${JSON.stringify(rules('type-late'))}));`);
    case '/dyn-fragment':
      return script(`const fragment = document.createRange().createContextualFragment(
          '<script type="speculationrules">' + ${JSON.stringify(rules('fragment'))} + '</scr' + 'ipt>');
        document.body.appendChild(fragment);`);
    case '/dyn-import':
      return script(`const parsed = new DOMParser().parseFromString(
          '<script type="speculationrules">' + ${JSON.stringify(rules('import'))} + '</scr' + 'ipt>',
          'text/html');
        document.body.append(document.importNode(parsed.querySelector('script'), true));
        const own = document.createElement('div');
        own.innerHTML = '<script type="speculationrules">' + ${JSON.stringify(rules('inner'))} + '</scr' + 'ipt>';
        document.body.append(own.firstChild.cloneNode(true));`);
    case '/dyn-attr-node':
      return script(`const parsed = document.createRange()
          .createContextualFragment('<i type="speculationrules"></i>').firstChild;
        const attr = parsed.getAttributeNode('type');
        parsed.removeAttributeNode(attr);
        const d = document.createElement('script');
        document.body.append(d);
        d.setAttributeNode(attr);
        d.appendChild(document.createTextNode(${JSON.stringify(rules('attr-node'))}));`);
    case '/dyn-attr-value':
      return script(`const e = document.createElement('script');
        e.setAttribute('type', 'module');
        document.body.append(e);
        e.getAttributeNode('type').value = 'speculationrules';
        e.appendChild(document.createTextNode(${JSON.stringify(rules('attr-value'))}));`);
    default:
      return '<p>ok</p>';
  }
}

beforeAll(async () => {
  decoy = http.createServer((req, res) => {
    decoyRequests.push(req.url ?? '');
    res.end('decoy');
  });
  decoy.on('connection', () => {
    decoyConnections += 1;
  });
  await new Promise<void>((resolve) => {
    decoy.listen(0, '127.0.0.1', resolve);
  });
  app = await startServer((req, res) => {
    const path = req.url ?? '/';
    if (path === '/rules.json') {
      res.writeHead(200, { 'content-type': 'application/speculationrules+json' });
      res.end(rules('header'));
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      ...(path === '/header' ? { 'speculation-rules': '"/rules.json"' } : {}),
    });
    res.end(`<!doctype html><html><head></head><body>${page(path)}<p>end</p></body></html>`);
  });
  pool = await createBrowserPool({ workers: 1, headless: true, signal: controller.signal });
});

afterAll(async () => {
  controller.abort();
  await pool.close();
  await app.close();
  await new Promise<void>((resolve) => {
    decoy.close(() => {
      resolve();
    });
  });
});

describe('speculation rules in the shared browser', () => {
  for (const path of [
    '/inline',
    '/encoded',
    '/header',
    '/dyn-type',
    '/dyn-late',
    '/dyn-attr-node',
    '/dyn-attr-value',
    '/dyn-type-late',
    '/dyn-fragment',
    '/dyn-import',
  ]) {
    it(`never reach a destination outside the OriginSet (${path})`, async () => {
      decoyRequests.length = 0;
      decoyConnections = 0;
      const ran = await pool.withContext(
        async (context) => {
          const tab = await context.newPage();
          await tab.goto(`${app.origin}${path}`);
          await tab.waitForTimeout(1_500);
          return tab.evaluate('window.ran === true');
        },
        { originSet: new OriginSet([app.origin]) },
      );
      expect(decoyRequests).toEqual([]);
      expect(decoyConnections).toBe(0);
      if (path.startsWith('/dyn-')) expect(ran).toBe(true);
    });
  }

  it('reports the type as unsupported and keeps ordinary scripts', async () => {
    const result = await pool.withContext(
      async (context) => {
        const tab = await context.newPage();
        await tab.goto(`${app.origin}/plain`);
        return tab.evaluate(
          "[HTMLScriptElement.supports('speculationrules'), HTMLScriptElement.supports('module')]",
        );
      },
      { originSet: new OriginSet([app.origin]) },
    );
    expect(result).toEqual([false, true]);
  });
});

describe('withoutSpeculationRules', () => {
  it('rewrites only speculation-rules start tags, first type attribute wins', () => {
    expect(withoutSpeculationRules('<script type=speculationrules>{}</script>')).toBe(
      '<script type="text/plain" data-verdict-speculation-rules="removed">{}</script>',
    );
    expect(
      withoutSpeculationRules('<SCRIPT data-x=">" type="&#115;peculationrules">x</SCRIPT>'),
    ).toContain('data-verdict-speculation-rules');
    const plain = '<script type="module" data-type="speculationrules">x</script>';
    expect(withoutSpeculationRules(plain)).toBe(plain);
    const second = '<script type="module" type="speculationrules">x</script>';
    expect(withoutSpeculationRules(second)).toBe(second);
  });
});
