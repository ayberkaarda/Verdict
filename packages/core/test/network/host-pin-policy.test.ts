import dns from 'node:dns';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBrowserPool, type BrowserPool } from '../../src/browser/pool.js';
import { OriginSet } from '../../src/network/index.js';

// Launches Chromium; CI runners need more than the 5 s default.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// A loopback attach host is pinned to its verified address (SPEC §4.6). The browser's own
// connections are pinned by its resolver rules; requests the network policy fetches itself (every
// routed request) must use the same address. Here the name first resolved to 127.0.0.1, where
// the app listens; a later DNS answer points it at 127.0.0.2, where another server listens on the
// same port. Nothing may reach that server.

const HOST = 'app.verdict-pin.test';

interface Recorded {
  readonly url: string;
  readonly host: string | undefined;
  readonly cookie: string | undefined;
}

interface Listening {
  readonly server: Server;
  readonly requests: Recorded[];
  close(): Promise<void>;
}

async function listen(
  address: string,
  port: number,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<Listening> {
  const requests: Recorded[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? '', host: req.headers.host, cookie: req.headers.cookie });
    handler(req, res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, resolve);
  });
  return {
    server,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}

let app: Listening;
let rebound: Listening | undefined;
let origin: string;
let pool: BrowserPool;
const controller = new AbortController();

beforeAll(async () => {
  app = await listen('127.0.0.1', 0, (req, res) => {
    switch (req.url) {
      case '/hop':
        res.writeHead(302, { location: '/data', 'set-cookie': 'hopped=1; Path=/' });
        res.end();
        return;
      case '/data':
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ from: 'app', cookie: req.headers.cookie ?? null }));
        return;
      default:
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>app</title><p id="who">app</p>');
    }
  });
  const { port } = app.server.address() as AddressInfo;
  origin = `http://${HOST}:${String(port)}`;
  // Linux and Windows route all of 127.0.0.0/8 to loopback; skip only if this host does not.
  rebound = await listen('127.0.0.2', port, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>rebound</title><p id="who">rebound</p>');
  }).catch(() => undefined);
  pool = await createBrowserPool({
    workers: 1,
    headless: true,
    signal: controller.signal,
    hostPins: { [HOST]: '127.0.0.1' },
  });
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await pool.close();
  await app.close();
  await rebound?.close();
});

/** Every DNS answer for the pinned name now points at the other server. */
function rebindDns(): string[] {
  const asked: string[] = [];
  const original = dns.promises.lookup.bind(dns.promises);
  vi.spyOn(dns.promises, 'lookup').mockImplementation(((hostname: string, options: unknown) => {
    asked.push(hostname);
    if (hostname === HOST) {
      const all = typeof options === 'object' && options !== null && 'all' in options;
      const answer = { address: '127.0.0.2', family: 4 };
      return Promise.resolve(all ? [answer] : answer);
    }
    return original(hostname, options as dns.LookupAllOptions);
  }) as typeof dns.promises.lookup);
  return asked;
}

describe('NetworkPolicy with a pinned host', () => {
  it.runIf(process.platform !== 'darwin')(
    'fetches routed navigations and subresources from the pinned address, never by DNS',
    async () => {
      expect(rebound, '127.0.0.2 is available').toBeDefined();
      const asked = rebindDns();
      const seen = await pool.withContext(
        async (context) => {
          await context.addCookies([{ name: 'session', value: 's1', url: origin }]);
          const page = await context.newPage();
          const response = await page.goto(`${origin}/`);
          const who = await page.textContent('#who');
          const data = await page.evaluate(() =>
            fetch('/hop').then((r) => r.json() as Promise<{ from: string; cookie: string | null }>),
          );
          const cookies = await context.cookies(origin);
          return { status: response?.status(), who, data, cookies };
        },
        { originSet: new OriginSet([origin]), signal: controller.signal },
      );

      expect(seen.status).toBe(200);
      expect(seen.who).toBe('app');
      expect(seen.data.from).toBe('app');
      // The jar's cookie went to the app; the cookie set on the redirect hop is in the jar under
      // the pinned name, so the next hop already carried it.
      expect(seen.data.cookie).toContain('session=s1');
      expect(seen.data.cookie).toContain('hopped=1');
      expect(seen.cookies.map((cookie) => [cookie.name, cookie.domain])).toEqual(
        expect.arrayContaining([
          ['session', HOST],
          ['hopped', HOST],
        ]),
      );
      expect(rebound?.requests).toEqual([]);
      expect(asked).not.toContain(HOST);
      expect(app.requests.map((request) => request.host)).toEqual(
        app.requests.map(() => `${HOST}:${origin.split(':').at(-1) ?? ''}`),
      );
    },
    60_000,
  );
});
