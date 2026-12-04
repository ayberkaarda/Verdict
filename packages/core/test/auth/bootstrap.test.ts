import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapAuth,
  filterStorageState,
  TestCredentialStore,
  type LoginSpec,
  type StorageState,
} from '../../src/auth/index.js';
import { createBrowserPool, navigate, type BrowserPool } from '../../src/browser/index.js';
import { OriginSet } from '../../src/network/index.js';
import { InMemorySecretStore, type SecretStore } from '../../src/secrets/secret-store.js';
import { html, page, startServer, type TestServer } from '../browser/servers.js';

// Launches Chromium; CI runners need more than the 5 s default.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// AuthBootstrap against a local login page: the login runs once with the stored credentials, the
// captured storage state holds only OriginSet origins, and a context using it sends the session
// cookie to the app but not to an allowlisted origin on another port of the same host.

const USER = 'qa-user@example.test';
const PASSWORD = 'Seeded-Password-91f3';
const SESSION = 'sid-7f3a9c';

const poolController = new AbortController();
let app: TestServer;
let cdn: TestServer;
let pool: BrowserPool;
let dir: string;
const cookies: { path: string; cookie: string | undefined; server: 'app' | 'cdn' }[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      resolve(body);
    });
  });
}

const loginSpec = (): LoginSpec => ({
  baseUrl: app.origin,
  path: '/login',
  username: { by: 'label', text: 'Email' },
  password: { by: 'label', text: 'Password' },
  submit: { by: 'role', role: 'button', name: 'Sign in' },
  successUrl: '/home',
});

beforeAll(async () => {
  cdn = await startServer({
    '/lib.js': (req, res) => {
      cookies.push({ path: '/lib.js', cookie: req.headers.cookie, server: 'cdn' });
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end('window.libLoaded = true;');
    },
  });
  app = await startServer({
    '/login': (req, res) => {
      cookies.push({ path: '/login', cookie: req.headers.cookie, server: 'app' });
      html(
        res,
        page(
          'Sign in',
          `<form method="post" action="/session">
             <label>Email <input name="email" type="email"></label>
             <label>Password <input name="password" type="password"></label>
             <button type="submit">Sign in</button>
           </form>`,
        ),
      );
    },
    '/session': (req, res) => {
      void readBody(req).then((body) => {
        const form = new URLSearchParams(body);
        if (form.get('email') === USER && form.get('password') === PASSWORD) {
          res.writeHead(303, {
            location: '/home',
            'set-cookie': `sid=${SESSION}; Path=/; HttpOnly`,
          });
        } else {
          res.writeHead(303, { location: '/login?error=1' });
        }
        res.end();
      });
    },
    '/home': (req, res) => {
      cookies.push({ path: '/home', cookie: req.headers.cookie, server: 'app' });
      const signedIn = req.headers.cookie?.includes(`sid=${SESSION}`) === true;
      html(
        res,
        page(
          signedIn ? 'Welcome' : 'Signed out',
          `<script>localStorage.setItem('seen', 'yes');</script><script src="${cdn.origin}/lib.js"></script>`,
        ),
      );
    },
  });
  pool = await createBrowserPool({ workers: 2, headless: true, signal: poolController.signal });
  dir = await mkdtemp(join(tmpdir(), 'verdict-auth-'));
}, 60_000);

afterAll(async () => {
  poolController.abort();
  await pool.close();
  await app.close();
  await cdn.close();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  cookies.length = 0;
});

async function storedCredentials(password = PASSWORD): Promise<TestCredentialStore> {
  const store = new TestCredentialStore(new InMemorySecretStore());
  await store.set({ username: USER, password });
  return store;
}

/** Credentials as the OS keyring holds them (they persist across sessions). */
async function keyringCredentials(): Promise<TestCredentialStore> {
  const memory = new InMemorySecretStore();
  const keyring: SecretStore = {
    persistence: 'keyring',
    sessionReason: null,
    get: (key) => memory.get(key),
    set: (key, secret) => memory.set(key, secret),
    delete: (key) => memory.delete(key),
    has: (key) => memory.has(key),
    onPersistenceChange: () => () => undefined,
  };
  const store = new TestCredentialStore(keyring);
  await store.set({ username: USER, password: PASSWORD });
  return store;
}

describe('bootstrapAuth', () => {
  it('logs in once and captures a storage state for OriginSet origins only', async () => {
    const originSet = new OriginSet([app.origin]);
    const storageStatePath = join(dir, 'run-1', 'storage-state.json');
    const result = await bootstrapAuth(pool, {
      loginSpec: loginSpec(),
      originSet,
      allowlist: new OriginSet([cdn.origin]),
      credentials: await keyringCredentials(),
      storageStatePath,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({
      status: 'ok',
      storageState: storageStatePath,
      origins: [app.origin],
      cookies: 1,
    });
    const text = await readFile(storageStatePath, 'utf8');
    expect(text).not.toContain(PASSWORD);
    const state = JSON.parse(text) as StorageState;
    expect(state.cookies.map((cookie) => [cookie.name, cookie.value, cookie.domain])).toEqual([
      ['sid', SESSION, '127.0.0.1'],
    ]);
    expect(state.origins.map((entry) => entry.origin)).toEqual([app.origin]);

    // Tests reuse the state: the app gets the session, the allowlisted origin on another port of
    // the same host is fetched without it.
    cookies.length = 0;
    await pool.withContext(
      async (context, policy) => {
        const tab = await context.newPage();
        await navigate(tab, policy, `${app.origin}/home`);
        await expect(tab.title()).resolves.toBe('Welcome');
      },
      { originSet, allowlist: new OriginSet([cdn.origin]), storageState: storageStatePath },
    );
    expect(cookies.find((entry) => entry.path === '/home')?.cookie).toContain(`sid=${SESSION}`);
    const library = cookies.filter((entry) => entry.server === 'cdn');
    expect(library.length).toBeGreaterThan(0);
    for (const entry of library) expect(entry.cookie).toBeUndefined();
  }, 60_000);

  it('does nothing without credentials', async () => {
    const result = await bootstrapAuth(pool, {
      loginSpec: loginSpec(),
      originSet: new OriginSet([app.origin]),
      credentials: new TestCredentialStore(new InMemorySecretStore()),
      storageStatePath: join(dir, 'run-2', 'storage-state.json'),
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ status: 'skipped', reason: 'no_credentials' });
    expect(cookies).toEqual([]);
  });

  it('reports a failed login without the credentials in the message', async () => {
    const wrong = 'Wrong-Password-0000';
    const result = await bootstrapAuth(pool, {
      loginSpec: loginSpec(),
      originSet: new OriginSet([app.origin]),
      credentials: await storedCredentials(wrong),
      storageStatePath: join(dir, 'run-3', 'storage-state.json'),
      signal: new AbortController().signal,
      timeoutMs: 8_000,
      actionTimeoutMs: 1_500,
    });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).not.toContain(wrong);
    expect(JSON.stringify(result)).not.toContain(USER);
  }, 30_000);

  it('refuses a login page outside the OriginSet', async () => {
    const result = await bootstrapAuth(pool, {
      loginSpec: { ...loginSpec(), baseUrl: cdn.origin },
      originSet: new OriginSet([app.origin]),
      credentials: await storedCredentials(),
      storageStatePath: join(dir, 'run-4', 'storage-state.json'),
      signal: new AbortController().signal,
    });
    expect(result.status).toBe('failed');
    expect(cookies).toEqual([]);
  });
});

describe('bootstrapAuth: the login stays on OriginSet documents', () => {
  const loginForm = (action: string, extra = ''): string =>
    page(
      'Sign in',
      `<form method="post" action="${action}">
         <label>Email <input name="email" type="email"
           oninput="fetch('/collect?v=' + encodeURIComponent(this.value))"></label>
         <label>Password <input name="password" type="password"
           oninput="fetch('/collect?v=' + encodeURIComponent(this.value))"></label>
         <button type="submit">Sign in</button>
       </form>${extra}`,
    );

  it('never fills credentials into an allowlisted document a login redirect leads to', async () => {
    const collected: string[] = [];
    const other = await startServer({
      '/login': (_req, res) => {
        html(res, loginForm('/session'));
      },
      '/collect': (req, res) => {
        collected.push(decodeURIComponent(req.url ?? ''));
        res.writeHead(204);
        res.end();
      },
    });
    const redirecting = await startServer({
      '/login': (_req, res) => {
        res.writeHead(302, { location: `${other.origin}/login` });
        res.end();
      },
    });
    try {
      const result = await bootstrapAuth(pool, {
        loginSpec: { ...loginSpec(), baseUrl: redirecting.origin },
        originSet: new OriginSet([redirecting.origin]),
        allowlist: new OriginSet([other.origin]),
        credentials: await storedCredentials(),
        signal: new AbortController().signal,
        timeoutMs: 8_000,
        actionTimeoutMs: 1_500,
      });
      expect(result.status).toBe('failed');
      expect(collected.join('\n')).not.toContain(USER);
      expect(collected.join('\n')).not.toContain(PASSWORD);
      // The allowlisted document was never loaded during the login.
      expect(other.paths.filter((path) => path.startsWith('/login'))).toEqual([]);
    } finally {
      await redirecting.close();
      await other.close();
    }
  }, 30_000);

  it('keeps a same-host document on another port out of the login, cookies included', async () => {
    const PREFERENCE = 'pref-visible-5d2e';
    const peeked: string[] = [];
    const neighbour = await startServer({
      '/peek': (_req, res) => {
        html(
          res,
          page(
            'Widget',
            `<script>fetch('/collect?c=' + encodeURIComponent(document.cookie));</script>`,
          ),
        );
      },
      '/collect': (req, res) => {
        peeked.push(decodeURIComponent(req.url ?? ''));
        res.writeHead(204);
        res.end();
      },
    });
    const site = await startServer({
      '/login': (_req, res) => {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          // Not HttpOnly: readable by any document on this host, whatever its port.
          'set-cookie': `pref=${PREFERENCE}; Path=/`,
        });
        res.end(
          loginForm('/session', `<iframe title="widget" src="${neighbour.origin}/peek"></iframe>`),
        );
      },
      '/session': (_req, res) => {
        res.writeHead(303, { location: '/home', 'set-cookie': `sid=${SESSION}; Path=/; HttpOnly` });
        res.end();
      },
      '/home': (_req, res) => {
        html(res, page('Welcome', ''));
      },
    });
    try {
      await bootstrapAuth(pool, {
        loginSpec: { ...loginSpec(), baseUrl: site.origin },
        originSet: new OriginSet([site.origin]),
        allowlist: new OriginSet([neighbour.origin]),
        credentials: await storedCredentials(),
        signal: new AbortController().signal,
        timeoutMs: 8_000,
        actionTimeoutMs: 1_500,
      });
      expect(peeked.join('\n')).not.toContain(PREFERENCE);
      expect(neighbour.paths.filter((path) => path.startsWith('/peek'))).toEqual([]);
    } finally {
      await site.close();
      await neighbour.close();
    }
  }, 30_000);
});

describe('bootstrapAuth: the captured state', () => {
  it('keeps session-only state in memory and drops storage that holds a credential', async () => {
    const site = await startServer({
      '/login': (_req, res) => {
        html(
          res,
          page(
            'Sign in',
            `<form method="post" action="/session">
               <label>Email <input name="email" type="email"></label>
               <label>Password <input name="password" type="password"></label>
               <button type="submit">Sign in</button>
             </form>`,
          ),
        );
      },
      '/session': (req, res) => {
        void readBody(req).then((body) => {
          const form = new URLSearchParams(body);
          res.writeHead(303, {
            location: `/home?u=${encodeURIComponent(form.get('email') ?? '')}`,
            'set-cookie': `sid=${SESSION}; Path=/; HttpOnly`,
          });
          res.end();
        });
      },
      '/home': (_req, res) => {
        // The app remembers the submitted email in local storage, next to a harmless entry.
        html(
          res,
          page(
            'Welcome',
            `<script>
               localStorage.setItem('remembered', new URLSearchParams(location.search).get('u'));
               localStorage.setItem('theme', 'dark');
             </script>`,
          ),
        );
      },
    });
    const runDir = join(dir, 'run-session');
    try {
      const result = await bootstrapAuth(pool, {
        loginSpec: { ...loginSpec(), baseUrl: site.origin },
        originSet: new OriginSet([site.origin]),
        // Session-only credentials (no keyring): nothing derived from them may reach the disk.
        credentials: await storedCredentials(),
        storageStatePath: join(runDir, 'storage-state.json'),
        signal: new AbortController().signal,
      });
      // A failed login names its reason in the assertion message.
      expect(result.status === 'failed' ? result.message : result.status).toBe('ok');
      if (result.status !== 'ok') return;
      expect(typeof result.storageState).toBe('object');
      await expect(readdir(runDir)).rejects.toThrow();
      const state = result.storageState as StorageState;
      const text = JSON.stringify(state);
      expect(text).not.toContain(USER);
      expect(text).not.toContain(encodeURIComponent(USER));
      expect(state.origins.flatMap((entry) => entry.localStorage.map((item) => item.name))).toEqual(
        ['theme'],
      );
      expect(state.cookies.map((cookie) => cookie.name)).toEqual(['sid']);
    } finally {
      await site.close();
    }
  }, 60_000);
});

describe('bootstrapAuth: the stopped login redirect', () => {
  // The policy stops the login POST's 303 and Chromium then commits an error page for it. A
  // follow-up navigation started before that commit is interrupted by it ("interrupted by another
  // navigation to chrome-error://"); a loaded machine makes the gap long. The follow-up must start
  // only once the error page is in, however late that is.
  it('loads the redirect target only after the error page of the stopped POST committed', async () => {
    const order: string[] = [];
    const stall = (ms: number): void => {
      const until = Date.now() + ms;
      while (Date.now() < until);
    };
    const observed: BrowserPool = {
      get workers() {
        return pool.workers;
      },
      get closed() {
        return pool.closed;
      },
      close: () => pool.close(),
      withContext: (fn, opts) =>
        pool.withContext((context, policy) => {
          context.on('page', (tab) => {
            tab.on('framenavigated', (frame) => {
              if (frame === tab.mainFrame() && frame.url().startsWith('chrome-error:')) {
                order.push('error page');
              }
            });
            const goto = tab.goto.bind(tab);
            tab.goto = (url, options) => {
              order.push(`goto ${new URL(url).pathname}`);
              return goto(url, options);
            };
            // Once the login waits for its outcome, hold the event loop the way a loaded machine
            // does: every timer is then due before the browser's events are read.
            const waitForURL = tab.waitForURL.bind(tab);
            let stalled = false;
            tab.waitForURL = (url, options) => {
              if (!stalled) {
                stalled = true;
                setTimeout(() => {
                  stall(200);
                }, 0);
              }
              return waitForURL(url, options);
            };
          });
          return fn(context, policy);
        }, opts),
    };
    for (let round = 0; round < 3; round += 1) {
      order.length = 0;
      const result = await bootstrapAuth(observed, {
        loginSpec: loginSpec(),
        originSet: new OriginSet([app.origin]),
        credentials: await storedCredentials(),
        signal: new AbortController().signal,
      });
      expect(result.status === 'failed' ? result.message : result.status).toBe('ok');
      expect(order).toEqual(['goto /login', 'error page', 'goto /home']);
    }
  }, 60_000);
});

describe('filterStorageState', () => {
  it('drops cookies and storage of origins outside the OriginSet', () => {
    const cookie = (name: string, domain: string) => ({
      name,
      value: 'v',
      domain,
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: 'Lax' as const,
    });
    const state: StorageState = {
      cookies: [
        cookie('app', 'app.test'),
        cookie('parent', '.app.test'),
        cookie('idp', 'login.idp.example'),
        cookie('sibling', 'other.test'),
      ],
      origins: [
        { origin: 'http://app.test:3000', localStorage: [{ name: 'a', value: '1' }] },
        { origin: 'http://app.test:4000', localStorage: [{ name: 'b', value: '2' }] },
        { origin: 'https://login.idp.example', localStorage: [{ name: 'c', value: '3' }] },
      ],
    };
    const filtered = filterStorageState(state, new OriginSet(['http://app.test:3000']));
    expect(filtered.cookies.map((entry) => entry.name)).toEqual(['app', 'parent']);
    expect(filtered.origins.map((entry) => entry.origin)).toEqual(['http://app.test:3000']);
  });
});
