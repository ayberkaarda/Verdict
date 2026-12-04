import {
  chromium,
  type APIResponse,
  type Browser,
  type BrowserContextOptions,
  type Page,
} from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createPolicedContext,
  gotoFollowingRedirects,
  OriginSet,
  type NetworkPolicyOptions,
  type PolicedContext,
} from '../../src/network/index.js';
import { redirect, sendHtml, startServer, type TestServer } from './servers.js';

// Launches Chromium; CI runners need more than the 5 s default.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Real headless Chromium against loopback servers: `app` is the OriginSet origin, `cdn` is on the
// same host but another port and only allowlisted, `foreign` is another local port that is in
// neither set.

let browser: Browser;
let app: TestServer;
let cdn: TestServer;
let foreign: TestServer;
const open: PolicedContext[] = [];
/** A secret that a URL cut at the 2 048-character log cap would leave half visible. */
const URL_SECRET = 'policy-Secret-7c41d9a2e6';
const redactSecret = (text: string): string => text.replaceAll(URL_SECRET, '[REDACTED:test]');

/** `<origin>/landing?pad=...&token=<secret>`, with the log cap falling inside the secret. */
function secretUrl(origin: string): string {
  const head = `${origin}/landing?pad=`;
  const pad = 'a'.repeat(2048 - head.length - '&token='.length - 8);
  return `${head}${pad}&token=${URL_SECRET}`;
}

/** Requests to `/flip-landing` so far: the first one answers 200, later ones redirect away. */
let flipLandingHits = 0;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  foreign = await startServer((_req, res) => {
    sendHtml(res, '<p>foreign</p>');
  });
  cdn = await startServer((req, res) => {
    if (req.url === '/nocors') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":"nocors"}');
      return;
    }
    if (req.url === '/cors') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': app.origin,
        'access-control-allow-credentials': 'true',
      });
      res.end('{"data":"cors"}');
      return;
    }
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
        case '/redirect-secret':
          redirect(res, secretUrl(foreign.origin));
          return;
        case '/redirect-long':
          redirect(res, secretUrl(app.origin));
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
        case '/flip-redirect':
          redirect(res, '/flip-landing');
          return;
        case '/flip-landing':
          flipLandingHits += 1;
          if (flipLandingHits === 1) sendHtml(res, '<p>landing</p>');
          else redirect(res, `${foreign.origin}/flip-escape`);
          return;
        case '/frame-redirect-cdn':
          sendHtml(res, '<iframe src="/redirect-cdn"></iframe>');
          return;
        case '/secret':
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"secret":"app-only"}');
          return;
        case '/login-form':
          sendHtml(
            res,
            '<form method="post" action="/login-307"><input name="password" type="password">' +
              '<button type="submit">Sign in</button></form>',
          );
          return;
        case '/login-303':
          res.writeHead(303, { location: '/landing', 'set-cookie': 'auth=1; Path=/' });
          res.end();
          return;
        case '/login-307':
          redirect(res, `${cdn.origin}/collect`, 307);
          return;
        case '/assets':
          sendHtml(
            res,
            '<link rel="stylesheet" href="/a.css"><script src="/b.js"></script><img src="/c.png">',
          );
          return;
        case '/worker.js':
          res.writeHead(200, { 'content-type': 'text/javascript' });
          res.end(
            `new WebSocket('ws://127.0.0.1:${String(foreign.port)}/from-url-worker');` +
              `fetch('${foreign.origin}/from-url-worker').catch(() => undefined);`,
          );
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

/** Resolves when Chromium commits its error page for a blocked main-frame navigation. */
function errorPageCommitted(page: Page): Promise<unknown> {
  return page.waitForEvent('framenavigated', {
    predicate: (frame) => frame === page.mainFrame() && frame.url().startsWith('chrome-error:'),
  });
}

/** A navigation the policy blocks; returns once Chromium has committed its error page. */
async function blockedGoto(page: Page, url: string): Promise<void> {
  const errorPage = errorPageCommitted(page);
  await expect(page.goto(url)).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
  await errorPage;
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

  describe('blocked-request log', () => {
    it('redacts a blocked URL before it caps it', async () => {
      const { context, policy } = await policed({ redact: redactSecret });
      const page = await context.newPage();
      await blockedGoto(page, secretUrl(foreign.origin));
      const entry = policy.blocked.at(-1);
      expect(entry).toMatchObject({ reason: 'origin_not_allowed', resourceType: 'document' });
      expect(entry?.url.length).toBeLessThanOrEqual(2048);
      expect(entry?.url).not.toContain(URL_SECRET.slice(0, 8));
    });

    it('redacts a refused redirect target before it caps it', async () => {
      const { context, policy } = await policed({ redact: redactSecret });
      const page = await context.newPage();
      await blockedGoto(page, `${app.origin}/redirect-secret`);
      const entry = policy.blocked.at(-1);
      expect(entry).toMatchObject({ reason: 'redirect_not_allowed', resourceType: 'document' });
      expect(entry?.redirectTo?.length).toBeLessThanOrEqual(2048);
      expect(entry?.redirectTo).not.toContain(URL_SECRET.slice(0, 8));
    });

    it('follows a checked redirect to its full target while the log keeps it redacted', async () => {
      const { context, policy } = await policed({ redact: redactSecret });
      const page = await context.newPage();
      const response = await gotoFollowingRedirects(page, policy, `${app.origin}/redirect-long`);
      expect(response?.status()).toBe(200);
      expect(page.url()).toBe(secretUrl(app.origin));
      const entry = policy.blocked.at(-1);
      expect(entry).toMatchObject({
        reason: 'redirect_not_replayable',
        url: `${app.origin}/redirect-long`,
      });
      // Redacted first, then capped: the cap may cut the marker, never the secret.
      expect(entry?.redirectTo).toContain('&token=[REDACTE');
      expect(JSON.stringify(policy.blocked)).not.toContain(URL_SECRET.slice(0, 8));
    });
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

  it('follows a redirect within the OriginSet as a navigation of its own', async () => {
    const { context, policy } = await policed();
    const page = await context.newPage();
    const response = await gotoFollowingRedirects(page, policy, `${app.origin}/redirect-local`);
    expect(response?.status()).toBe(200);
    expect(page.url()).toBe(`${app.origin}/landing`);
    expect(policy.blocked.at(-1)).toMatchObject({
      reason: 'redirect_not_replayable',
      url: `${app.origin}/redirect-local`,
      redirectTo: `${app.origin}/landing`,
    });
  });

  it('checks every hop of a navigation chain, not only the first', async () => {
    // Chromium follows a 3xx handed to it without calling the route again, so a second hop
    // that leaves the OriginSet must be caught by the handler itself.
    const { context, policy } = await policed();
    const page = await context.newPage();
    await expect(
      gotoFollowingRedirects(page, policy, `${app.origin}/chain-foreign`),
    ).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
    expect(hits(app, '/redirect-foreign')).toBeGreaterThan(0);
    expect(hits(foreign, '/landing')).toBe(0);
    expect(policy.blocked.at(-1)).toMatchObject({
      reason: 'redirect_not_allowed',
      url: `${app.origin}/redirect-foreign`,
      redirectTo: `${foreign.origin}/landing`,
    });
  });

  it('checks every hop of a fetch chain, not only the first', async () => {
    const { context, policy } = await policed();
    const page = await context.newPage();
    await page.goto(`${app.origin}/home`);
    const before = hits(app, '/redirect-foreign');
    const outcome = await page.evaluate(
      (url) =>
        fetch(url).then(
          () => 'loaded',
          () => 'blocked',
        ),
      `${app.origin}/chain-foreign`,
    );
    expect(outcome).toBe('blocked');
    expect(hits(app, '/redirect-foreign')).toBe(before + 1);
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
    const { context, policy } = await policed({}, sessionCookie());
    const page = await context.newPage();
    const response = await gotoFollowingRedirects(page, policy, `${app.origin}/redirect-cdn`);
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

  describe('redirected navigations', () => {
    it('never lets the browser follow a navigation redirect unchecked', async () => {
      // `/flip-landing` answers 200 to its first request and redirects to `foreign` after that:
      // a policy that probes the chain and then lets the browser fetch the target again would
      // let the second answer through.
      flipLandingHits = 0;
      const { context, policy } = await policed();
      const page = await context.newPage();
      await blockedGoto(page, `${app.origin}/flip-redirect`);
      expect(policy.blocked.at(-1)).toMatchObject({
        reason: 'redirect_not_replayable',
        resourceType: 'document',
        redirectTo: `${app.origin}/flip-landing`,
      });
      // The first real navigation to the target sees its 200 ...
      const first = await gotoFollowingRedirects(page, policy, `${app.origin}/flip-redirect`);
      expect(first?.status()).toBe(200);
      expect(page.url()).toBe(`${app.origin}/flip-landing`);
      // ... and the next one, which redirects away, is checked like any other request.
      await expect(
        gotoFollowingRedirects(page, policy, `${app.origin}/flip-redirect`),
      ).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
      expect(hits(foreign, '/flip-escape')).toBe(0);
      expect(policy.blocked.at(-1)).toMatchObject({
        reason: 'redirect_not_allowed',
        redirectTo: `${foreign.origin}/flip-escape`,
      });
    });

    it('keeps the cookie a redirected form post sets, and the target is reachable', async () => {
      const { context, policy } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/home`);
      await Promise.all([
        errorPageCommitted(page),
        page.evaluate(`(() => {
          const form = document.createElement('form');
          form.method = 'post';
          form.action = '/login-303';
          document.body.appendChild(form);
          form.submit();
        })()`),
      ]);
      expect(policy.blocked.at(-1)).toMatchObject({
        reason: 'redirect_not_replayable',
        method: 'POST',
        redirectTo: `${app.origin}/landing`,
      });
      expect((await context.cookies()).map((c) => c.name)).toContain('auth');
      await page.goto(`${app.origin}/landing`);
      expect(app.requests.at(-1)?.cookie).toContain('auth=1');
    });

    const committed = (target: Page | ReturnType<Page['frames']>[number]): Promise<unknown> =>
      target.evaluate('location.origin + " " + document.body.innerText');

    it('never commits an allowlisted document under the app origin (page)', async () => {
      const { context, policy } = await policed({}, sessionCookie());
      const page = await context.newPage();
      await blockedGoto(page, `${app.origin}/redirect-cdn`);
      expect(await committed(page)).not.toContain('cdn');
      const response = await gotoFollowingRedirects(page, policy, `${app.origin}/redirect-cdn`);
      expect(response?.status()).toBe(200);
      expect(page.url()).toBe(`${cdn.origin}/landing`);
      expect(await committed(page)).toBe(`${cdn.origin} cdn`);
    });

    it('never commits an allowlisted document under the app origin (popup)', async () => {
      const { context, policy } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/home`);
      const cdnBefore = hits(cdn, '/landing');
      const [popup] = await Promise.all([
        context.waitForEvent('page'),
        page.evaluate("window.open('/redirect-cdn')"),
      ]);
      await expect
        .poll(() => policy.blocked.some((b) => b.url === `${app.origin}/redirect-cdn`))
        .toBe(true);
      await popup.waitForLoadState();
      expect(policy.blocked.at(-1)).toMatchObject({
        reason: 'redirect_not_replayable',
        redirectTo: `${cdn.origin}/landing`,
      });
      expect(await committed(popup)).not.toContain('cdn');
      expect(hits(cdn, '/landing')).toBe(cdnBefore);
    });

    it('never commits an allowlisted document under the app origin (frame)', async () => {
      const { context, policy } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/frame-redirect-cdn`);
      await expect
        .poll(() => policy.blocked.some((b) => b.url === `${app.origin}/redirect-cdn`))
        .toBe(true);
      for (const frame of page.frames()) {
        await frame.waitForLoadState();
        expect(await committed(frame)).not.toContain('cdn');
      }
    });
  });

  describe('CORS', () => {
    const read = (url: string): string => `fetch(${JSON.stringify(url)}, { credentials: 'include' })
      .then((r) => r.text()).then((t) => 'read:' + t, () => 'unreadable')`;

    it('a document outside the OriginSet cannot read an app response', async () => {
      const { context, policy } = await policed({}, sessionCookie());
      const page = await context.newPage();
      await page.goto(`${cdn.origin}/page`);
      expect(await page.evaluate(read(`${app.origin}/secret`))).toBe('unreadable');
      expect(policy.blocked.at(-1)).toMatchObject({
        reason: 'cross_origin_not_allowed',
        resourceType: 'fetch',
      });
    });

    it('keeps native CORS between OriginSet origins', async () => {
      const { context } = await policed({ originSet: new OriginSet([app.origin, cdn.origin]) });
      const page = await context.newPage();
      await page.goto(`${app.origin}/home`);
      expect(await page.evaluate(read(`${cdn.origin}/nocors`))).toBe('unreadable');
      expect(await page.evaluate(read(`${cdn.origin}/cors`))).toBe('read:{"data":"cors"}');
    });
  });

  describe('allowlisted origins', () => {
    it('sends only safe headers, whatever the page or context adds', async () => {
      const { context } = await policed(
        {},
        { extraHTTPHeaders: { Authorization: 'Bearer seeded', 'X-API-Key': 'seeded-key' } },
      );
      const page = await context.newPage();
      await page.goto(`${app.origin}/with-cdn`);
      expect(app.requests.at(-1)?.headers.authorization).toBe('Bearer seeded');
      await page.evaluate(
        (url) =>
          fetch(url, { headers: { 'X-Custom-Token': 'page-secret' } }).then(
            () => 'loaded',
            () => 'blocked',
          ),
        `${cdn.origin}/lib.js?fetch`,
      );
      const libHits = cdn.requests.filter((r) => r.url.startsWith('/lib.js')).slice(-2);
      expect(libHits.map((r) => r.url)).toEqual(['/lib.js', '/lib.js?fetch']);
      for (const hit of libHits) {
        expect(hit.headers.authorization).toBeUndefined();
        expect(hit.headers['x-api-key']).toBeUndefined();
        expect(hit.headers['x-custom-token']).toBeUndefined();
        expect(hit.cookie).toBeUndefined();
      }
    });

    it('never forwards a submitted password through a 307 to an allowlisted origin', async () => {
      const { context, policy } = await policed({}, sessionCookie());
      const page = await context.newPage();
      await page.goto(`${app.origin}/login-form`);
      await page.fill('input[name=password]', 'hunter2');
      await Promise.all([errorPageCommitted(page), page.click('button')]);
      expect(hits(app, '/login-307')).toBe(1);
      expect(hits(cdn, '/collect')).toBe(0);
      // A navigation stops at its first redirect; a POST is never re-issued as one of its own.
      expect(policy.blocked.at(-1)).toMatchObject({
        reason: 'redirect_not_replayable',
        method: 'POST',
        redirectTo: `${cdn.origin}/collect`,
      });
      // A fetch walks the chain and is refused at the hop that would carry the body out.
      await page.goto(`${app.origin}/home`);
      const outcome = await page.evaluate(
        (url) =>
          fetch(url, { method: 'POST', body: 'password=hunter2' }).then(
            () => 'loaded',
            () => 'blocked',
          ),
        `${app.origin}/login-307`,
      );
      expect(outcome).toBe('blocked');
      expect(hits(app, '/login-307')).toBe(2);
      expect(hits(cdn, '/collect')).toBe(0);
      expect(policy.blocked.at(-1)).toMatchObject({
        reason: 'external_method_not_allowed',
        redirectTo: `${cdn.origin}/collect`,
      });
    });

    it('refuses a POST to an allowlisted origin', async () => {
      const { context, policy } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/home`);
      const outcome = await page.evaluate(
        (url) =>
          fetch(url, { method: 'POST', body: 'password=hunter2' }).then(
            () => 'loaded',
            () => 'blocked',
          ),
        `${cdn.origin}/collect`,
      );
      expect(outcome).toBe('blocked');
      expect(hits(cdn, '/collect')).toBe(0);
      expect(policy.blocked.at(-1)).toMatchObject({ reason: 'external_method_not_allowed' });
    });
  });

  it('disposes every APIResponse it fulfils', async () => {
    const { context } = await policed();
    const probe: APIResponse = await context.request.get(`${app.origin}/home`);
    await probe.dispose();
    const dispose = vi.spyOn(Object.getPrototypeOf(probe) as APIResponse, 'dispose');
    try {
      const before = app.requests.length;
      const page = await context.newPage();
      await page.goto(`${app.origin}/assets`);
      await page.waitForLoadState('load');
      const served = app.requests.length - before;
      expect(served).toBeGreaterThanOrEqual(4);
      await expect.poll(() => dispose.mock.calls.length).toBeGreaterThanOrEqual(served);
    } finally {
      dispose.mockRestore();
    }
  });

  describe('workers', () => {
    // A blob worker, a shared worker, a URL worker and a worker made through a fresh iframe's
    // constructor, each opening a WebSocket (and a fetch) to `foreign`.
    const spawnWorkers = (wsBase: string, httpBase: string): string => `(async () => {
      const code = (tag) => "new WebSocket(" + JSON.stringify(${JSON.stringify(wsBase)} + '/' + tag) + ");" +
        "fetch(" + JSON.stringify(${JSON.stringify(httpBase)} + '/' + tag) + ").catch(() => undefined);" +
        "onconnect = () => undefined;";
      const blob = (tag) => URL.createObjectURL(new Blob([code(tag)], { type: 'text/javascript' }));
      const attempts = [
        () => new Worker(blob('from-worker')),
        () => new SharedWorker(blob('from-shared-worker')),
        () => new Worker('/worker.js'),
        () => {
          const frame = document.createElement('iframe');
          document.body.appendChild(frame);
          return new frame.contentWindow.Worker(blob('from-frame-worker'));
        },
      ];
      for (const attempt of attempts) {
        try { attempt(); } catch {}
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    })()`;

    it('control: an unpoliced context lets a worker reach a foreign WebSocket', async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.goto(`${app.origin}/worker-control`);
        const before = foreign.upgrades.length;
        await page.evaluate(spawnWorkers(`ws://127.0.0.1:${String(foreign.port)}`, foreign.origin));
        expect(foreign.upgrades.length).toBeGreaterThan(before);
      } finally {
        await context.close();
      }
    });

    it('no worker of a policed page reaches a foreign origin', async () => {
      const { context } = await policed();
      const page = await context.newPage();
      await page.goto(`${app.origin}/worker-page`);
      const upgrades = foreign.upgrades.length;
      const requests = foreign.requests.length;
      await page.evaluate(spawnWorkers(`ws://127.0.0.1:${String(foreign.port)}`, foreign.origin));
      expect(foreign.upgrades.slice(upgrades)).toEqual([]);
      expect(foreign.requests.slice(requests)).toEqual([]);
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
