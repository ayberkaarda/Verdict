import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LoginSpec } from '../../src/auth/bootstrap.js';
import type { TestCredentialSource } from '../../src/auth/credentials.js';
import { createBrowserPool, type BrowserPool } from '../../src/browser/pool.js';
import {
  createProbeClientFactory,
  createProbePostGate,
  probeContextOptions,
} from '../../src/probes/browser.js';
import { createProbeBudget } from '../../src/probes/budget.js';
import { createProbeDispatcher } from '../../src/probes/client.js';
import { createProbeScope } from '../../src/probes/scope.js';
import type { ProbeClients, ProbeScopeController, ProbeSurface } from '../../src/probes/types.js';
import { createRedactor } from '../../src/security/redactor.js';
import { startServer, type TestServer } from '../network/servers.js';

// Regression tests of the probe browser hardening (review findings 4–9 and 15).

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const USER = 'alice@example.test';
const PASSWORD = 'fixture-pass-4821';
const SID = 'sid-7f3a9c2d81';
const PREF = 'pref-visible-55';

let app: TestServer;
let pool: BrowserPool;
const poolController = new AbortController();
/** How the app answers POST /logout: `ok` (303 + clear), `error` (500), `noop` (200, no clear). */
let logoutMode: 'ok' | 'error' | 'noop' = 'ok';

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

function html(res: ServerResponse, body: string, status = 200): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

/** A page script that sends whatever is typed into the password field to its own origin. */
const LEAK =
  '<script>document.addEventListener("input", (e) => {' +
  ' if (e.target.type === "password") new Image().src = "/leak?p=" + encodeURIComponent(e.target.value); });</script>';

const FIELDS =
  '<label>Email <input name="email"></label>' +
  '<label>Password <input name="password" type="password"></label>';

function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', app.origin);
  const signedIn = (req.headers.cookie ?? '').includes(`sid=${SID}`);
  const path = url.pathname;
  if (path === '/login' && req.method === 'POST') {
    void readBody(req).then((body) => {
      const form = new URLSearchParams(body);
      if (form.get('email') === USER && form.get('password') === PASSWORD) {
        res.writeHead(303, {
          location: '/account',
          'set-cookie': [`sid=${SID}; Path=/; HttpOnly`, `pref=${PREF}; Path=/`],
        });
        res.end();
      } else {
        // Echoes the submitted password, as careless apps do.
        html(
          res,
          `<p>Wrong password ${form.get('password') ?? ''}</p><form method="post" action="/login">${FIELDS}<button>Sign in</button></form>`,
          401,
        );
      }
    });
    return;
  }
  if (path === '/login') {
    html(
      res,
      `<form method="post" action="/login">${FIELDS}<button>Sign in</button></form>` +
        `<img src="http://localhost:${String(app.port)}/cross-origin-pixel">`,
    );
    return;
  }
  if (path === '/login-get') {
    html(
      res,
      `<form method="get" action="/login-get">${FIELDS}<button>Sign in</button></form>${LEAK}`,
    );
    return;
  }
  if (path === '/login-outside') {
    html(
      res,
      `<form method="post" action="/login-outside">${FIELDS}</form>` +
        `<button type="button" onclick="fetch('/side-channel')">Sign in</button>` +
        LEAK,
    );
    return;
  }
  if (path === '/login-formaction') {
    html(
      res,
      `<form method="post" action="/login-formaction">${FIELDS}` +
        '<button formaction="/steal">Sign in</button></form>' +
        LEAK,
    );
    return;
  }
  if (path === '/account') {
    if (!signedIn) {
      res.writeHead(302, { location: '/login' });
      res.end();
      return;
    }
    html(
      res,
      `<p>Signed in as ${USER}, session ${SID}</p>` +
        '<form method="post" action="/logout"><button>Log out</button></form>' +
        '<script>fetch("/echo?c=" + encodeURIComponent(document.cookie));</script>',
    );
    return;
  }
  if (path === '/logout' && req.method === 'POST') {
    if (logoutMode === 'error') html(res, 'boom', 500);
    else if (logoutMode === 'noop') html(res, '<p>bye</p>');
    else {
      res.writeHead(303, { location: '/login', 'set-cookie': 'sid=; Path=/; Max-Age=0' });
      res.end();
    }
    return;
  }
  if (path === '/fresh') {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'set-cookie': 'tok=fresh-token-918273; Path=/',
    });
    res.end('your token is fresh-token-918273');
    return;
  }
  if (path === '/forms') {
    html(
      res,
      '<form id="a" method="post" action="/submit"></form>' +
        '<script>window.post = () => fetch("/submit", { method: "POST" }).then(r => r.status, () => 0);</script>',
    );
    return;
  }
  if (path === '/many') {
    html(res, Array.from({ length: 20 }, (_, i) => `<img src="/img/${String(i)}">`).join(''));
    return;
  }
  html(res, `<p>${path}</p>`);
}

const loginSpec = (path = '/login'): LoginSpec => ({
  baseUrl: app.origin,
  path,
  username: { by: 'label', text: 'Email' },
  password: { by: 'label', text: 'Password' },
  submit: { by: 'role', role: 'button', name: 'Sign in' },
  successUrl: '/account',
});

const credentials: TestCredentialSource = {
  load: () => Promise.resolve({ username: USER, password: PASSWORD }),
};

const ALIAS = (): string => `http://localhost:${String(app.port)}`;

function scope(): ProbeScopeController {
  return createProbeScope({
    runOrigins: [app.origin, ALIAS()],
    managedOrigins: [app.origin, ALIAS()],
    authorisedOrigins: new Map(),
    hostPins: {},
  });
}

function surface(path = '/login'): ProbeSurface {
  return {
    origins: [app.origin],
    pages: [],
    forms: [],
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
    loginSpec: loginSpec(path),
    hasCredentials: true,
  };
}

async function withClients<T>(
  fn: (clients: ProbeClients) => Promise<T>,
  path = '/login',
): Promise<T> {
  const budget = createProbeBudget({ timeMs: 60_000 });
  // The run's shared pool only says a browser may run; the probes launch their own browser.
  const shared: BrowserPool = {
    workers: 1,
    closed: false,
    withContext: () => Promise.reject(new Error('the shared browser was used for probes')),
    close: () => Promise.resolve(),
  };
  const clients = createProbeClientFactory({ pool: shared, dedicatedBrowser: true })({
    scope: scope(),
    budget,
    redactor: createRedactor({ dynamicSecrets: [PASSWORD] }),
    surface: surface(path),
    loginSpec: loginSpec(path),
    credentials,
  });
  try {
    return await fn(clients);
  } finally {
    await clients.close();
    budget.dispose();
  }
}

const since = (mark: number): string[] =>
  app.requests.slice(mark).map((r) => `${r.method} ${r.url}`);

beforeAll(async () => {
  app = await startServer(handler);
  pool = await createBrowserPool({ workers: 2, headless: true, signal: poolController.signal });
});

afterAll(async () => {
  poolController.abort();
  await pool.close();
  await app.close();
});

describe('credential-bearing contexts (finding 4)', () => {
  it('reach only the login origin and restore cookies with their attributes', async () => {
    logoutMode = 'ok';
    const mark = app.requests.length;
    await withClients(async (clients) => {
      const browser = clients.forProbe('auth_bypass').browser;
      if (browser === null) throw new Error('no browser');
      const login = await browser.login();
      if (!login.ok) throw new Error(login.reason);
      const [action] = browser.logoutActions();
      if (action === undefined) throw new Error('no logout action');
      expect((await browser.logout(login.session, action)).ok).toBe(true);
    });
    const sent = app.requests.slice(mark);
    // The login page's image on the other authorised origin was never requested.
    expect(sent.some((r) => r.url === '/cross-origin-pixel')).toBe(false);
    // In the logout context the app's script sees the non-HttpOnly cookie, never the HttpOnly one.
    const echo = sent.find((r) => r.url.startsWith('/echo'));
    const seen = decodeURIComponent(echo?.url.slice('/echo?c='.length) ?? '');
    expect(seen).toContain(`pref=${PREF}`);
    expect(seen).not.toContain(SID);
  });
});

describe('login form verification (finding 5)', () => {
  it('refuses a GET login form before anything is typed', async () => {
    const mark = app.requests.length;
    const result = await withClients(
      (clients) => clients.forProbe('idor').browser?.login() ?? Promise.reject(new Error('none')),
      '/login-get',
    );
    expect(result).toEqual({ ok: false, reason: 'login_failed' });
    expect(since(mark).some((r) => r.includes('/leak'))).toBe(false);
    expect(
      since(mark).some((r) => r.includes(encodeURIComponent(PASSWORD)) || r.includes(PASSWORD)),
    ).toBe(false);
  });

  it('refuses a submitter that posts elsewhere', async () => {
    const mark = app.requests.length;
    const result = await withClients(
      (clients) => clients.forProbe('idor').browser?.login() ?? Promise.reject(new Error('none')),
      '/login-formaction',
    );
    expect(result).toEqual({ ok: false, reason: 'login_failed' });
    expect(since(mark).some((r) => r.includes('/steal') || r.includes('/leak'))).toBe(false);
  });
});

describe('login submitter verification (finding 5)', () => {
  it('refuses a submit control that is not a submitter of the login form', async () => {
    const mark = app.requests.length;
    const result = await withClients(
      (clients) => clients.forProbe('idor').browser?.login() ?? Promise.reject(new Error('none')),
      '/login-outside',
    );
    expect(result).toEqual({ ok: false, reason: 'login_failed' });
    expect(since(mark).some((r) => r.includes('/leak') || r.includes('/side-channel'))).toBe(false);
  });
});

describe('one-shot POST permission (finding 6)', () => {
  it('admits only the armed form navigation of the armed page, once', async () => {
    const probeScope = scope();
    probeScope.allowPost(`${app.origin}/submit`);
    const posts = createProbePostGate();
    const mark = app.requests.length;
    await pool.withContext(
      async (context) => {
        const page = await context.newPage();
        const other = await context.newPage();
        await page.goto(`${app.origin}/forms`);
        await other.goto(`${app.origin}/forms`);
        posts.arm(page, `${app.origin}/submit`);
        // A background POST of the armed page and a form POST of another page are refused.
        expect(await page.evaluate('window.post()')).toBe(0);
        await other.locator('#a').evaluate((form) => {
          (form as unknown as { requestSubmit(): void }).requestSubmit();
        });
        await other.waitForTimeout(300);
        // The armed navigation passes once; a second one is refused.
        await page.locator('#a').evaluate((form) => {
          (form as unknown as { requestSubmit(): void }).requestSubmit();
        });
        await page.waitForURL(`${app.origin}/submit`);
        await page.goto(`${app.origin}/forms`);
        await page.locator('#a').evaluate((form) => {
          (form as unknown as { requestSubmit(): void }).requestSubmit();
        });
        await page.waitForTimeout(300);
      },
      probeContextOptions({
        scope: probeScope,
        probe: 'auth_bypass',
        posts,
        signal: poolController.signal,
        redactor: createRedactor({}),
      }),
    );
    expect(since(mark).filter((r) => r.startsWith('POST'))).toEqual(['POST /submit']);
  });
});

describe('browser request accounting (finding 7)', () => {
  it('charges every subresource and stops at the probe cap', async () => {
    const budget = createProbeBudget({ timeMs: 60_000, caps: { reflected_xss: 5 } });
    const mark = app.requests.length;
    await pool.withContext(
      async (context) => {
        const page = await context.newPage();
        await page.goto(`${app.origin}/many`);
        await page.waitForTimeout(500);
      },
      probeContextOptions({
        scope: scope(),
        probe: 'reflected_xss',
        budget,
        dispatcher: createProbeDispatcher(),
        signal: poolController.signal,
        redactor: createRedactor({}),
      }),
    );
    budget.dispose();
    expect(app.requests.length - mark).toBe(5);
    expect(budget.usedBy('reflected_xss')).toBe(5);
    expect(budget.byKind).toMatchObject({ navigation: 1, http: 4 });
  });
});

describe('no redirect following (finding 8)', () => {
  it('logs in without loading the redirect target', async () => {
    const mark = app.requests.length;
    const ok = await withClients(async (clients) => {
      const result = await clients.forProbe('idor').browser?.login();
      return result?.ok;
    });
    expect(ok).toBe(true);
    expect(since(mark)).toEqual(['GET /login', 'POST /login']);
  });
});

describe('run-time secrets in exchanges (finding 9)', () => {
  it('masks session cookie values, cookies set on the response and synthetic passwords', async () => {
    await withClients(async (clients) => {
      const { http, browser } = clients.forProbe('idor');
      if (browser === null) throw new Error('no browser');
      const login = await browser.login();
      if (!login.ok) throw new Error(login.reason);
      const account = await http.get(`${app.origin}/account`, { session: login.session });
      expect(account.text()).toContain(SID);
      expect(account.exchange.bodyExcerpt).not.toContain(SID);
      const fresh = await http.get(`${app.origin}/fresh`);
      expect(fresh.exchange.bodyExcerpt).not.toContain('fresh-token-918273');

      const rate = clients.forProbe('rate_limit').browser;
      if (rate === null) throw new Error('no browser');
      const attempt = await rate.attemptSyntheticLogin('abc123');
      expect(attempt.status).toBe(401);
      const echoed = /Wrong password (\S+)/.exec(attempt.text())?.[1] ?? '';
      expect(echoed.length).toBe(24);
      expect(attempt.exchange.bodyExcerpt).not.toContain(echoed);
    });
  });
});

describe('logout acceptance (finding 15)', () => {
  for (const mode of ['error', 'noop'] as const) {
    it(`is not ok when the app answers ${mode}`, async () => {
      logoutMode = mode;
      try {
        const result = await withClients(async (clients) => {
          const browser = clients.forProbe('auth_bypass').browser;
          if (browser === null) throw new Error('no browser');
          const login = await browser.login();
          if (!login.ok) throw new Error(login.reason);
          const [action] = browser.logoutActions();
          if (action === undefined) throw new Error('no logout action');
          return browser.logout(login.session, action);
        });
        expect(result).toEqual({ ok: false, reason: 'no_logout' });
      } finally {
        logoutMode = 'ok';
      }
    });
  }
});
