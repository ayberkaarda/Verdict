import { chromium, type Browser, type BrowserContextOptions } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPolicedContext,
  OriginSet,
  type NetworkPolicyOptions,
  type PolicedContext,
} from '../../src/network/index.js';
import { redirect, sendHtml, startServer, type TestServer } from './servers.js';

// Real headless Chromium against loopback servers: `app` is the OriginSet origin, `cdn` is on the
// same host but another port and only allowlisted, `foreign` is another local port that is in
// neither set.

let browser: Browser;
let app: TestServer;
let cdn: TestServer;
let foreign: TestServer;
const open: PolicedContext[] = [];

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  foreign = await startServer((_req, res) => {
    sendHtml(res, '<p>foreign</p>');
  });
  cdn = await startServer((req, res) => {
    if (req.url === '/lib.js') {
      res.writeHead(200, {
        'content-type': 'text/javascript',
        'set-cookie': 'planted=1; Path=/',
      });
      res.end('window.libLoaded = true;');
      return;
    }
    sendHtml(res, '<p>cdn</p>');
  });
  app = await startServer(
    (req, res) => {
      switch (req.url) {
        case '/redirect-foreign':
          redirect(res, `${foreign.origin}/landing`);
          return;
        case '/redirect-local':
          redirect(res, '/landing');
          return;
        case '/chain-foreign':
          redirect(res, '/redirect-foreign', 301);
          return;
        case '/redirect-cdn':
          redirect(res, `${cdn.origin}/landing`);
          return;
        case '/with-cdn':
          sendHtml(res, `<script src="${cdn.origin}/lib.js"></script>`);
          return;
        case '/sw.js':
          res.writeHead(200, { 'content-type': 'text/javascript' });
          res.end('self.addEventListener("fetch", () => {});');
          return;
        default:
          sendHtml(res, '<p>app</p>');
      }
    },
    { acceptWebSockets: true },
  );
}, 60_000);

afterAll(async () => {
  for (const { context, policy } of open) {
    await context.close().catch(() => undefined);
    await policy.dispose();
  }
  await browser.close();
  await Promise.all([app.close(), cdn.close(), foreign.close()]);
});

async function policed(
  overrides: Partial<NetworkPolicyOptions> = {},
  contextOptions: BrowserContextOptions = {},
): Promise<PolicedContext> {
  const result = await createPolicedContext(
    browser,
    {
      originSet: new OriginSet([app.origin]),
      allowlist: new OriginSet([cdn.origin]),
      ...overrides,
    },
    contextOptions,
  );
  open.push(result);
  return result;
}

function hits(server: TestServer, path: string): number {
  return server.requests.filter((r) => r.url === path).length;
}

const sessionCookie = (): BrowserContextOptions => ({
  storageState: {
    cookies: [
      {
        name: 'session',
        value: 'secret',
        domain: '127.0.0.1',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: 'Lax',
      },
    ],
    origins: [],
  },
});

describe('NetworkPolicy', () => {
  it('loads OriginSet pages', async () => {
    const { context } = await policed();
    const page = await context.newPage();
    const response = await page.goto(`${app.origin}/home`);
    expect(response?.status()).toBe(200);
    expect(await page.textContent('p')).toBe('app');
  });

  it('blocks navigation to another local port', async () => {
    const { context, policy } = await policed();
    const page = await context.newPage();
    await expect(page.goto(`${foreign.origin}/nav`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
    expect(hits(foreign, '/nav')).toBe(0);
    expect(policy.blocked).toContainEqual(
      expect.objectContaining({
        reason: 'origin_not_allowed',
        resourceType: 'document',
        severity: 'warning',
        origin: foreign.origin,
      }),
    );
  });

  it('blocks a fetch to another local port', async () => {
    const { context, policy } = await policed();
    const page = await context.newPage();
    await page.goto(`${app.origin}/home`);
    const outcome = await page.evaluate(
      (url) =>
        fetch(url).then(
          () => 'loaded',
          () => 'blocked',
        ),
      `${foreign.origin}/data`,
    );
    expect(outcome).toBe('blocked');
    expect(hits(foreign, '/data')).toBe(0);
    expect(policy.blocked.at(-1)).toMatchObject({
      reason: 'origin_not_allowed',
      resourceType: 'fetch',
    });
  });

  it('never navigates to 0.0.0.0, even for an OriginSet port', async () => {
    const { context, policy } = await policed({
      originSet: new OriginSet([app.origin, `http://0.0.0.0:${String(app.port)}`]),
    });
    const page = await context.newPage();
    const before = app.requests.length;
    await expect(page.goto(`http://0.0.0.0:${String(app.port)}/zero`)).rejects.toThrow();
    expect(app.requests.length).toBe(before);
    expect(policy.blocked.some((b) => b.url.includes('0.0.0.0'))).toBe(true);
  });

  it('blocks a redirect to a foreign origin at the redirect hop', async () => {
    const { context, policy } = await policed();
    const page = await context.newPage();
    await expect(page.goto(`${app.origin}/redirect-foreign`)).rejects.toThrow(
      /ERR_BLOCKED_BY_CLIENT/,
    );
    expect(hits(app, '/redirect-foreign')).toBeGreaterThan(0);
    expect(hits(foreign, '/landing')).toBe(0);
    expect(policy.blocked.at(-1)).toMatchObject({
      reason: 'redirect_not_allowed',
      resourceType: 'document',
      redirectTo: `${foreign.origin}/landing`,
    });
  });

  it('follows a redirect within the OriginSet', async () => {
    const { context } = await policed();
    const page = await context.newPage();
    const response = await page.goto(`${app.origin}/redirect-local`);
    expect(response?.status()).toBe(200);
    expect(page.url()).toBe(`${app.origin}/landing`);
  });

  it('checks every hop of a chain, not only the first', async () => {
    // Chromium follows a 3xx handed to it without calling the route again, so a second hop
    // that leaves the OriginSet must be caught by the handler itself.
    const { context, policy } = await policed();
    const page = await context.newPage();
    await expect(page.goto(`${app.origin}/chain-foreign`)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
    expect(hits(app, '/redirect-foreign')).toBeGreaterThan(0);
    expect(hits(foreign, '/landing')).toBe(0);
    expect(policy.blocked.at(-1)).toMatchObject({
      reason: 'redirect_not_allowed',
      url: `${app.origin}/chain-foreign`,
      redirectTo: `${foreign.origin}/landing`,
    });
  });

  it('blocks a fetch whose redirect leaves the OriginSet', async () => {
    const { context, policy } = await policed();
    const page = await context.newPage();
    await page.goto(`${app.origin}/home`);
    const before = hits(foreign, '/landing');
    const outcome = await page.evaluate(
      (url) =>
        fetch(url).then(
          () => 'loaded',
          () => 'blocked',
        ),
      `${app.origin}/redirect-foreign`,
    );
    expect(outcome).toBe('blocked');
    expect(hits(foreign, '/landing')).toBe(before);
    expect(policy.blocked.at(-1)).toMatchObject({
      reason: 'redirect_not_allowed',
      resourceType: 'fetch',
    });
  });

  it('fetches an allowlisted redirect target without cookies', async () => {
    const { context } = await policed({}, sessionCookie());
    const page = await context.newPage();
    const response = await page.goto(`${app.origin}/redirect-cdn`);
    expect(response?.status()).toBe(200);
    expect(await page.textContent('p')).toBe('cdn');
    const appHit = app.requests.filter((r) => r.url === '/redirect-cdn').at(-1);
    const cdnHit = cdn.requests.filter((r) => r.url === '/landing').at(-1);
    expect(appHit?.cookie).toContain('session=secret');
    expect(cdnHit).toBeDefined();
    expect(cdnHit?.cookie).toBeUndefined();
  });

  describe('with storageState', () => {
    it('control: a same-host OriginSet port does receive the cookie', async () => {
      const { context } = await policed(
        { originSet: new OriginSet([app.origin, cdn.origin]) },
        sessionCookie(),
      );
      const page = await context.newPage();
      await page.goto(`${app.origin}/with-cdn`);
      expect(await page.evaluate('window.libLoaded === true')).toBe(true);
      expect(cdn.requests.filter((r) => r.url === '/lib.js').at(-1)?.cookie).toContain(
        'session=secret',
      );
    });

    it('fetches an allowlisted resource on another port without cookies', async () => {
      const { context } = await policed({}, sessionCookie());
      const page = await context.newPage();
      await page.goto(`${app.origin}/with-cdn`);
      expect(await page.evaluate('window.libLoaded === true')).toBe(true);
      expect(app.requests.filter((r) => r.url === '/with-cdn').at(-1)?.cookie).toContain(
        'session=secret',
      );
      const libHit = cdn.requests.filter((r) => r.url === '/lib.js').at(-1);
      expect(libHit).toBeDefined();
      expect(libHit?.cookie).toBeUndefined();
      expect(libHit?.headers.authorization).toBeUndefined();
      // Its Set-Cookie never reaches the browser's jar.
      expect((await context.cookies()).map((c) => c.name)).toEqual(['session']);
    });
  });

  describe('WebSockets', () => {
    // Runs in the page; written as source text because the tests have no DOM typings.
    const probe = (url: string): string => `new Promise((resolve) => {
      const ws = new WebSocket(${JSON.stringify(url)});
      ws.onopen = () => resolve('open');
      ws.onclose = (event) => resolve('closed:' + event.code);
      setTimeout(() => resolve('timeout'), 5000);
    })`;

    it('closes a WebSocket to a foreign origin', async () => {
      const { context, policy } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/home`);
      const wsUrl = `ws://127.0.0.1:${String(foreign.port)}/socket`;
      const state = await page.evaluate(probe(wsUrl));
      expect(state).toMatch(/^closed:/);
      expect(foreign.upgrades).toHaveLength(0);
      expect(policy.blocked.at(-1)).toMatchObject({
        reason: 'websocket_not_allowed',
        resourceType: 'websocket',
        severity: 'warning',
      });
    });

    it('passes a WebSocket to an OriginSet origin through', async () => {
      const { context } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/home`);
      const state = await page.evaluate(probe(`ws://127.0.0.1:${String(app.port)}/socket`));
      expect(state).toBe('open');
      expect(app.upgrades).toContain('/socket');
    });
  });

  describe('service workers', () => {
    const register =
      "navigator.serviceWorker.register('/sw.js').then((r) => (r ? 'registered' : 'blocked'), () => 'failed')";
    const registrations = 'navigator.serviceWorker.getRegistrations().then((r) => r.length)';

    it('control: an unpoliced context registers a service worker', async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(`${app.origin}/sw-control`);
        expect(await page.evaluate(register)).toBe('registered');
        expect(await page.evaluate(registrations)).toBe(1);
      } finally {
        await context.close();
      }
    });

    it('blocks service workers in a policed context', async () => {
      const { context } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/sw-page`);
      expect(await page.evaluate(register)).not.toBe('registered');
      expect(await page.evaluate(registrations)).toBe(0);
      expect(context.serviceWorkers()).toHaveLength(0);
    });

    it('refuses a service-worker script fetch', async () => {
      const { context, policy } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/home`);
      const outcome = await page.evaluate(
        "fetch('/sw.js', { headers: { 'Service-Worker': 'script' } }).then(() => 'loaded', () => 'blocked')",
      );
      expect(outcome).toBe('blocked');
      expect(policy.blocked.at(-1)).toMatchObject({ reason: 'service_worker_not_allowed' });
    });
  });
});
