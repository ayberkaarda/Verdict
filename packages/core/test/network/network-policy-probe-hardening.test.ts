import type { Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createBrowserPool,
  type BrowserPool,
  type WithContextOptions,
} from '../../src/browser/pool.js';
import { OriginSet } from '../../src/network/index.js';
import { sendHtml, startServer, type TestServer } from './servers.js';

// Probe-context hardening of NetworkPolicy (SPEC §9.7): every hop of a `loopbackOnly` context is
// fetched from a verified loopback address with one canonical pin lookup; peer networking that no
// route handler sees is removed; WebSockets and redirects are stopped; every hop passes the
// dispatch gate; policy-owned fetches are capped while read and end with the policy's lifetime.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PINNED = 'pin.verdict-probe.test';
let app: TestServer;
let pool: BrowserPool;
const controller = new AbortController();
let inFlight = 0;
let maxInFlight = 0;
const openSockets = new Set<Socket>();

beforeAll(async () => {
  app = await startServer(
    (req, res) => {
      const path = req.url ?? '';
      if (path === '/many') {
        const images = Array.from({ length: 12 }, (_, i) => `<img src="/img/${String(i)}">`);
        sendHtml(
          res,
          images.join('') +
            '<script>try { new WebSocket("ws://" + location.host + "/socket"); } catch (e) {}</script>',
        );
      } else if (path.startsWith('/img/')) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        setTimeout(() => {
          inFlight -= 1;
          res.writeHead(200, { 'content-type': 'image/gif' });
          res.end();
        }, 30);
      } else if (path === '/redirecting-image') {
        sendHtml(res, '<img src="/redir">');
      } else if (path === '/redir') {
        res.writeHead(302, { location: '/redir-target' });
        res.end();
      } else if (path === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(200_000));
      } else if (path === '/slow') {
        openSockets.add(req.socket);
        req.socket.on('close', () => openSockets.delete(req.socket));
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('start');
        // Never ends: only a cancelled fetch releases the connection.
      } else {
        sendHtml(res, `<p>ok ${path}</p>`);
      }
    },
    { acceptWebSockets: true },
  );
  pool = await createBrowserPool({
    workers: 2,
    headless: true,
    signal: controller.signal,
    hostPins: { [PINNED]: '127.0.0.1' },
  });
});

afterAll(async () => {
  controller.abort();
  await pool.close();
  await app.close();
});

const probe = (overrides: Partial<WithContextOptions> = {}): WithContextOptions => ({
  originSet: new OriginSet([app.origin]),
  loopbackOnly: true,
  followRedirects: false,
  allowWebSockets: false,
  disablePeerNetworking: true,
  ...overrides,
});

describe('loopback addresses (finding 1)', () => {
  it('looks a pinned name up once, canonically, also with a trailing dot', async () => {
    const dotted = `http://${PINNED}.:${String(app.port)}`;
    const status = await pool.withContext(
      async (context) => (await (await context.newPage()).goto(`${dotted}/dot`))?.status(),
      probe({ originSet: new OriginSet([dotted]) }),
    );
    expect(status).toBe(200);
    expect(app.requests.at(-1)?.url).toBe('/dot');
  });

  it('refuses an unpinned localhost whose resolved address is not loopback', async () => {
    const localhost = `http://localhost:${String(app.port)}`;
    const before = app.requests.length;
    const blocked = await pool.withContext(
      async (context, policy) => {
        const page = await context.newPage();
        await expect(page.goto(`${localhost}/evil`)).rejects.toThrow();
        return policy.blocked.map((entry) => entry.reason);
      },
      probe({
        originSet: new OriginSet([localhost]),
        resolveHost: () => Promise.resolve([{ address: '10.0.0.7', family: 4 }]),
      }),
    );
    expect(blocked).toEqual(['origin_not_allowed']);
    expect(app.requests.length).toBe(before);
  });

  it('fetches an unpinned localhost from a verified loopback address', async () => {
    const localhost = `http://localhost:${String(app.port)}`;
    const status = await pool.withContext(
      async (context) => (await (await context.newPage()).goto(`${localhost}/local`))?.status(),
      probe({
        originSet: new OriginSet([localhost]),
        resolveHost: () =>
          Promise.resolve([
            { address: '::1', family: 6 },
            { address: '127.0.0.1', family: 4 },
          ]),
      }),
    );
    expect(status).toBe(200);
  });
});

describe('peer networking (finding 2)', () => {
  it('removes WebRTC and WebTransport from documents and child frames', async () => {
    const seen = await pool.withContext(async (context) => {
      const page = await context.newPage();
      await page.goto(`${app.origin}/rtc`);
      // A child frame read synchronously right after it is attached.
      return page.evaluate<string[]>(`(() => {
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const child = frame.contentWindow;
        return [
          typeof window.RTCPeerConnection,
          typeof window.webkitRTCPeerConnection,
          typeof window.WebTransport,
          typeof child.RTCPeerConnection,
        ];
      })()`);
    }, probe());
    expect(seen).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  });

  it('leaves them alone in ordinary contexts', async () => {
    const seen = await pool.withContext(
      async (context) => {
        const page = await context.newPage();
        await page.goto(`${app.origin}/rtc`);
        return page.evaluate<string>('typeof window.RTCPeerConnection');
      },
      { originSet: new OriginSet([app.origin]) },
    );
    expect(seen).toBe('function');
  });
});

describe('dispatch accounting (finding 7) and redirects (finding 8)', () => {
  it('charges and serialises every hop, refuses beyond the cap, closes WebSockets', async () => {
    const before = app.requests.length;
    const upgrades = app.upgrades.length;
    maxInFlight = 0;
    let admitted = 0;
    let active = 0;
    let maxActive = 0;
    await pool.withContext(
      async (context) => {
        const page = await context.newPage();
        await page.goto(`${app.origin}/many`);
        await page.waitForTimeout(1_000);
      },
      probe({
        dispatchGate: async () => {
          if (admitted >= 6) return null;
          admitted += 1;
          while (active > 0) await new Promise((resolve) => setTimeout(resolve, 5));
          active += 1;
          maxActive = Math.max(maxActive, active);
          return () => {
            active -= 1;
          };
        },
      }),
    );
    const sent = app.requests.slice(before);
    expect(sent.length).toBe(6);
    expect(maxActive).toBe(1);
    expect(maxInFlight).toBe(1);
    expect(app.upgrades.length).toBe(upgrades);
  });

  it('stops a subresource redirect at its first hop', async () => {
    const before = app.requests.length;
    const blocked = await pool.withContext(async (context, policy) => {
      const page = await context.newPage();
      await page.goto(`${app.origin}/redirecting-image`);
      await page.waitForTimeout(300);
      return policy.blocked.map((entry) => [entry.reason, policy.fullUrls(entry)?.status]);
    }, probe());
    expect(app.requests.slice(before).map((r) => r.url)).toEqual(['/redirecting-image', '/redir']);
    expect(blocked).toEqual([['redirect_not_replayable', 302]]);
  });
});

describe('policy-owned fetches (finding 11)', () => {
  it('refuses a body beyond the cap while reading it', async () => {
    await pool.withContext(
      async (context) => {
        const page = await context.newPage();
        await expect(page.goto(`${app.origin}/big`)).rejects.toThrow();
      },
      probe({ maxResponseBytes: 10_000 }),
    );
  });

  it('cancels an in-flight fetch when the context signal aborts', async () => {
    const abort = new AbortController();
    const done = pool
      .withContext(
        async (context) => {
          const page = await context.newPage();
          await page.goto(`${app.origin}/slow`, { timeout: 20_000 }).catch(() => undefined);
        },
        probe({ signal: abort.signal }),
      )
      .catch(() => undefined);
    const started = Date.now();
    while (openSockets.size === 0 && Date.now() - started < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(openSockets.size).toBe(1);
    abort.abort();
    const abortedAt = Date.now();
    while (openSockets.size > 0 && Date.now() - abortedAt < 3_000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Closed by the cancelled fetch itself, not by the hop timeout.
    expect(Date.now() - abortedAt).toBeLessThan(3_000);
    expect(openSockets.size).toBe(0);
    await done;
  });
});
