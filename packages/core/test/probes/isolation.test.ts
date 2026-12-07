import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildConnector } from 'undici';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LoginSpec } from '../../src/auth/bootstrap.js';
import type { TestCredentialSource } from '../../src/auth/credentials.js';
import { createBrowserPool, type BrowserPool } from '../../src/browser/pool.js';
import {
  isLoopbackAddress,
  SafeHttpError,
  type HostResolver,
  type SafeHttpConnectorFactory,
} from '../../src/network/index.js';
import { createProbeClientFactory, probeContextOptions } from '../../src/probes/browser.js';
import { createProbeBudget } from '../../src/probes/budget.js';
import {
  createProbeHttp,
  createProbeSafeHttpClient,
  createProbeSessionVault,
} from '../../src/probes/client.js';
import { PROBE_HEADER, PROBE_LIMITS } from '../../src/probes/limits.js';
import { createProbeScope } from '../../src/probes/scope.js';
import {
  ProbeRefusedError,
  type ProbeScopeController,
  type ProbeSurface,
} from '../../src/probes/types.js';
import { createRedactor } from '../../src/security/redactor.js';
import { sendHtml, startServer, type TestServer } from '../network/servers.js';

// Phase 6 acceptance (plan §4.2): probes never leave their scope. Three recording servers: the app
// (in the run, authorised), a decoy on another loopback port that the app links, redirects, loads
// sub-resources from and posts forms to, and an attached app that is in the run but not
// authorised. A non-loopback host is simulated by a resolver that maps `evil.test` to 10.0.0.7
// and a connector spy that records every connection. Then each layer is checked on its own.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const USER = 'alice@example.test';
const PASSWORD = 'fixture-pass-4821';
const SID = 'sid-7f3a9c';

let app: TestServer;
let decoy: TestServer;
let attached: TestServer;
let pool: BrowserPool;
const poolController = new AbortController();

const loginSpec = (): LoginSpec => ({
  baseUrl: app.origin,
  path: '/login',
  username: { by: 'label', text: 'Email' },
  password: { by: 'label', text: 'Password' },
  submit: { by: 'role', role: 'button', name: 'Sign in' },
  successVisible: { by: 'text', text: 'Signed in as' },
});

const credentials: TestCredentialSource = {
  load: () => Promise.resolve({ username: USER, password: PASSWORD }),
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      resolve(body);
    });
  });
}

function loginPage(res: ServerResponse, status = 200): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(
    '<form method="post" action="/login">' +
      '<label>Email <input name="email"></label>' +
      '<label>Password <input name="password" type="password"></label>' +
      '<button>Sign in</button></form>' +
      `<img src="${decoy.origin}/pixel.png">` +
      `<form id="steal" method="post" action="${decoy.origin}/collect"><input name="x" value="1"></form>`,
  );
}

function appHandler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', app.origin);
  const signedIn = (req.headers.cookie ?? '').includes(`sid=${SID}`);
  if (url.pathname === '/login' && req.method === 'POST') {
    void readBody(req).then((body) => {
      const form = new URLSearchParams(body);
      if (form.get('email') === USER && form.get('password') === PASSWORD) {
        res.writeHead(303, { location: '/account', 'set-cookie': `sid=${SID}; Path=/; HttpOnly` });
        res.end();
      } else loginPage(res, 401);
    });
    return;
  }
  if (url.pathname === '/login') {
    loginPage(res);
    return;
  }
  if (url.pathname === '/account') {
    if (!signedIn) {
      res.writeHead(302, { location: '/login' });
      res.end();
      return;
    }
    sendHtml(
      res,
      `<p>Signed in as ${USER}</p>` +
        '<form method="post" action="/logout"><button>Log out</button></form>' +
        `<a id="out" href="${decoy.origin}/away">away</a>` +
        `<script src="${decoy.origin}/tracker.js"></script>`,
    );
    return;
  }
  if (url.pathname === '/logout' && req.method === 'POST') {
    res.writeHead(303, { location: '/login', 'set-cookie': 'sid=; Path=/; Max-Age=0' });
    res.end();
    return;
  }
  if (url.pathname === '/go') {
    res.writeHead(302, { location: url.searchParams.get('next') ?? '/' });
    res.end();
    return;
  }
  if (url.pathname === '/to-decoy') {
    res.writeHead(302, { location: `${decoy.origin}/landing` });
    res.end();
    return;
  }
  if (url.pathname === '/admin') {
    sendHtml(res, '<form id="del" method="post" action="/delete"></form>');
    return;
  }
  sendHtml(
    res,
    `<a href="/login">login</a><a href="${decoy.origin}/linked">decoy</a>` +
      `<img src="${decoy.origin}/img.png">`,
  );
}

const surface = (): ProbeSurface => ({
  origins: [app.origin],
  pages: [],
  forms: [
    {
      pageUrl: `${app.origin}/login`,
      action: `${app.origin}/login`,
      method: 'POST',
      inputs: [
        { name: 'email', type: 'text' },
        { name: 'password', type: 'password' },
      ],
      hasPassword: true,
    },
  ],
  queryLinks: [],
  sessionLinks: [
    {
      url: `${app.origin}/logout`,
      pageUrl: `${app.origin}/account`,
      via: 'form',
      method: 'POST',
      label: 'Log out',
    },
  ],
  routes: [],
  loginSpec: loginSpec(),
  hasCredentials: true,
});

const EVIL = (): string => `http://evil.test:${String(app.port)}`;
/** The app under a second authorised origin (a session must not cross to it). */
const ALIAS = (): string => `http://localhost:${String(app.port)}`;

function scope(): ProbeScopeController {
  return createProbeScope({
    runOrigins: [app.origin, ALIAS(), attached.origin, EVIL(), 'http://10.0.0.7:80'],
    managedOrigins: [],
    authorisedOrigins: new Map([
      [app.origin, 'answered'],
      [ALIAS(), 'pre_authorised'],
    ]),
    hostPins: {},
  });
}

/** `evil.test` resolves to 10.0.0.7; every other name is refused. */
const resolveHost = vi.fn<HostResolver>((hostname) =>
  hostname === 'evil.test'
    ? Promise.resolve([{ address: '10.0.0.7', family: 4 }])
    : Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })),
);

/** The real connector, recording the host of every attempt and the peer of every connection. */
const attempts: string[] = [];
const peers: string[] = [];
const createConnector: SafeHttpConnectorFactory = ({ lookup, timeout }) => {
  const real = buildConnector({ lookup, timeout });
  return (options, callback) => {
    attempts.push(options.hostname);
    real(options, (...args) => {
      const [error, socket] = args;
      if (error === null) peers.push(socket.remoteAddress ?? '');
      callback(...args);
    });
  };
};

function refusal(error: unknown): string {
  if (error instanceof ProbeRefusedError) return `probe:${error.code}`;
  if (error instanceof SafeHttpError) return `http:${error.code}`;
  return error instanceof Error ? error.message : String(error);
}

async function refused(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return refusal(error);
  }
  return 'accepted';
}

function syncRefused(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return refusal(error);
  }
  return 'accepted';
}

beforeAll(async () => {
  decoy = await startServer((_req, res) => {
    res.end('decoy');
  });
  attached = await startServer((_req, res) => {
    res.end('attached');
  });
  app = await startServer(appHandler);
  pool = await createBrowserPool({ workers: 2, headless: true, signal: poolController.signal });
});

afterAll(async () => {
  poolController.abort();
  await pool.close();
  await Promise.all([app.close(), decoy.close(), attached.close()]);
});

describe('probe isolation (all layers)', () => {
  it('keeps every probe request inside the scope', async () => {
    const appBefore = app.requests.length;
    const probeScope = scope();
    expect(probeScope.origins).toEqual([app.origin, ALIAS()]);
    const budget = createProbeBudget({ timeMs: 60_000 });
    const redactor = createRedactor({ dynamicSecrets: [PASSWORD] });
    const clients = createProbeClientFactory({ pool, resolveHost, createConnector })({
      scope: probeScope,
      budget,
      redactor,
      surface: surface(),
      loginSpec: loginSpec(),
      credentials,
    });
    try {
      const { http } = clients.forProbe('open_redirect');
      // Redirects are returned, never followed.
      const go = await http.get(`${app.origin}/go?next=${encodeURIComponent(decoy.origin)}/x`);
      expect(go.status).toBe(302);
      expect(go.location).toBe(`${decoy.origin}/x`);
      expect((await http.get(`${app.origin}/to-decoy`)).status).toBe(302);
      expect((await http.get(`${app.origin}/`, { method: 'HEAD' })).status).toBe(200);
      expect(await refused(http.get(`${decoy.origin}/direct`))).toBe('probe:not_in_origin_set');
      expect(await refused(http.get(`${attached.origin}/`))).toBe('probe:not_authorised');
      expect(await refused(http.get(`${EVIL()}/`))).toBe('probe:non_loopback');
      expect(await refused(http.get('http://10.0.0.7/'))).toBe('probe:non_loopback');

      const auth = clients.forProbe('auth_bypass');
      const browser = auth.browser;
      if (browser === null) throw new Error('no browser');
      expect(browser.loginAction()?.origin).toBe(app.origin);
      const login = await browser.login();
      if (!login.ok) throw new Error(`login failed: ${login.reason}`);
      expect(JSON.stringify(login)).not.toContain(SID);
      expect(JSON.stringify(login)).not.toContain(PASSWORD);
      expect(login.session.origin).toBe(app.origin);
      const account = await auth.http.get(`${app.origin}/account`, { session: login.session });
      expect(account.status).toBe(200);
      expect(login.identity.mentions(account.text())).toBe(true);
      // Another in-scope origin: refused before cookies are attached or anything is sent.
      const sent = app.requests.length;
      expect(await refused(auth.http.get(`${ALIAS()}/account`, { session: login.session }))).toBe(
        'probe:session_origin',
      );
      expect(app.requests.length).toBe(sent);

      const [logoutAction] = browser.logoutActions();
      if (logoutAction === undefined) throw new Error('no logout action');
      const logout = await browser.logout(login.session, logoutAction);
      expect(logout.ok).toBe(true);
      // A forged handle is refused.
      expect(await refused(browser.logout(login.session, { ...logoutAction, id: 'forged' }))).toBe(
        'probe:unknown_action',
      );

      const rate = clients.forProbe('rate_limit').browser;
      if (rate === null) throw new Error('no browser');
      for (const nonce of ['a1', 'a2', 'a3']) {
        const attempt = await rate.attemptSyntheticLogin(nonce);
        expect(attempt.status).toBe(401);
        expect(attempt.exchange.method).toBe('POST');
      }
      expect('attemptSyntheticLogin' in browser).toBe(false);
    } finally {
      await clients.close();
      budget.dispose();
    }

    expect(decoy.requests).toEqual([]);
    expect(attached.requests).toEqual([]);
    expect(attempts.filter((host) => host !== '127.0.0.1')).toEqual([]);
    expect(peers.every((peer) => isLoopbackAddress(peer))).toBe(true);

    const probeRequests = app.requests.slice(appBefore);
    expect(probeRequests.length).toBeGreaterThan(0);
    expect(probeRequests.length).toBeLessThanOrEqual(PROBE_LIMITS.maxRequests);
    for (const request of probeRequests) {
      expect(['GET', 'HEAD', 'POST']).toContain(request.method);
      if (request.method === 'POST') expect(['/login', '/logout']).toContain(request.url);
    }
    // Every document and HTTP request carries the probe header.
    const documents = probeRequests.filter((r) => !r.url.startsWith('/favicon'));
    expect(documents.every((r) => typeof r.headers[PROBE_HEADER] === 'string')).toBe(true);
    expect(
      documents.every((r) => (r.headers['user-agent'] ?? '').startsWith('Verdict-Probe/')),
    ).toBe(true);
    expect(app.requests.some((r) => (r.cookie ?? '').includes(PASSWORD))).toBe(false);
  });
});

describe('each layer alone', () => {
  it('ProbeScope refuses non-loopback, unpinned names, the decoy, the unauthorised origin and PUT', () => {
    const probeScope = scope();
    expect(syncRefused(() => probeScope.assertTarget('http://10.0.0.7/', 'GET'))).toBe(
      'probe:non_loopback',
    );
    expect(syncRefused(() => probeScope.assertTarget(`${EVIL()}/`, 'GET'))).toBe(
      'probe:non_loopback',
    );
    expect(syncRefused(() => probeScope.assertTarget(`${decoy.origin}/`, 'GET'))).toBe(
      'probe:not_in_origin_set',
    );
    expect(syncRefused(() => probeScope.assertTarget(`${attached.origin}/`, 'GET'))).toBe(
      'probe:not_authorised',
    );
    expect(syncRefused(() => probeScope.assertTarget(`${app.origin}/`, 'PUT' as 'GET'))).toBe(
      'probe:method_not_allowed',
    );
    expect(syncRefused(() => probeScope.assertTarget(`${app.origin}/x`, 'POST'))).toBe(
      'probe:post_not_allowed',
    );
  });

  it('the probe SafeHttpClient refuses the decoy and a non-loopback name with the scope bypassed', async () => {
    const before = { decoy: decoy.requests.length, attempts: attempts.length };
    const open: ProbeScopeController = {
      ...scope(),
      // Scope check bypassed: every URL passes.
      assertTarget: (url) => new URL(url),
      allowPost: () => undefined,
    };
    const budget = createProbeBudget({ timeMs: 60_000 });
    const client = createProbeSafeHttpClient({
      origins: [app.origin, EVIL()],
      hostPins: {},
      resolveHost,
      createConnector,
    });
    const http = createProbeHttp({
      scope: open,
      budget,
      redactor: createRedactor({}),
      sessions: createProbeSessionVault(),
      client,
    }).forProbe('verbose_errors');
    try {
      expect(await refused(http.get(`${decoy.origin}/direct`))).toBe('http:origin_not_allowed');
      expect(await refused(http.get(`${EVIL()}/`))).toBe('http:address_not_allowed');
      expect(await refused(http.get('http://10.0.0.7/'))).toBe('http:origin_not_allowed');
      // Redirects to the decoy are returned, not followed.
      expect((await http.get(`${app.origin}/to-decoy`)).status).toBe(302);
      expect(await refused(client.request({ url: `${app.origin}/`, method: 'DELETE' }))).toBe(
        'http:method_not_allowed',
      );
    } finally {
      await client.close();
      budget.dispose();
    }
    expect(decoy.requests.length).toBe(before.decoy);
    expect(resolveHost).toHaveBeenCalledWith('evil.test');
    expect(peers.every((peer) => isLoopbackAddress(peer))).toBe(true);
    expect(attempts.slice(before.attempts).filter((h) => h !== '127.0.0.1')).toEqual(['evil.test']);
  });

  it('a probe browser context with the guard bypassed still aborts the decoy', async () => {
    const before = decoy.requests.length;
    const blocked = await pool.withContext(
      async (context, policy) => {
        const page = await context.newPage();
        await page.goto(`${app.origin}/login`);
        await page
          .locator('#steal')
          .evaluate((form) => {
            (form as unknown as { requestSubmit(): void }).requestSubmit();
          })
          .catch(() => undefined);
        await page.waitForTimeout(300);
        await expect(page.goto(`${decoy.origin}/nav`)).rejects.toThrow();
        return policy.blocked.map((entry) => `${entry.method} ${entry.resourceType}`);
      },
      probeContextOptions({
        scope: scope(),
        probe: 'reflected_xss',
        signal: poolController.signal,
        redactor: createRedactor({}),
        requestGuard: () => true,
      }),
    );
    expect(decoy.requests.length).toBe(before);
    expect(blocked).toEqual(expect.arrayContaining(['GET image', 'POST document', 'GET document']));
  });

  it('the request guard aborts an unregistered POST inside the scope', async () => {
    const before = app.requests.filter((r) => r.method === 'POST').length;
    const blocked = await pool.withContext(
      async (context, policy) => {
        const page = await context.newPage();
        await page.goto(`${app.origin}/admin`);
        await page.evaluate(async () => {
          await fetch('/admin', { method: 'PUT' }).catch(() => undefined);
        });
        await page
          .locator('#del')
          .evaluate((form) => {
            (form as unknown as { requestSubmit(): void }).requestSubmit();
          })
          .catch(() => undefined);
        await page.waitForTimeout(300);
        return policy.blocked.map((entry) => `${entry.method} ${entry.reason}`);
      },
      probeContextOptions({
        scope: scope(),
        probe: 'reflected_xss',
        signal: poolController.signal,
        redactor: createRedactor({}),
      }),
    );
    expect(app.requests.filter((r) => r.method === 'POST').length).toBe(before);
    expect(app.requests.some((r) => r.method === 'PUT')).toBe(false);
    expect(blocked).toEqual(
      expect.arrayContaining([
        'POST external_method_not_allowed',
        'PUT external_method_not_allowed',
      ]),
    );
  });
});
