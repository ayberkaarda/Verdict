import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBrowserPool, type BrowserPool } from '../../src/browser/pool.js';
import { OriginSet, type GuardedRequest } from '../../src/network/index.js';
import { sendHtml, startServer, type TestServer } from './servers.js';

// The probe options of NetworkPolicy (SPEC §9.7): `loopbackOnly` aborts every host that is not a
// loopback literal, `localhost` or a name pinned to loopback, even inside the OriginSet; a
// `requestGuard` decides each request (redirect hops included) before it is forwarded.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PINNED = 'app.verdict-probe.test';
let app: TestServer;
let pool: BrowserPool;
const controller = new AbortController();

beforeAll(async () => {
  app = await startServer(
    (req, res) => {
      const path = req.url ?? '';
      if (path === '/form') {
        sendHtml(
          res,
          '<form method="post" action="/submit"><input name="a" value="1"><button>go</button></form>' +
            '<form id="del" method="post" action="/delete"></form>',
        );
      } else if (path === '/fetch-hop') {
        res.writeHead(307, { location: '/after-hop' });
        res.end();
      } else sendHtml(res, `<p>ok ${path}</p>`);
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

const pinnedOrigin = (): string => `http://${PINNED}:${String(app.port)}`;

describe('NetworkPolicy loopbackOnly', () => {
  it('aborts a non-loopback literal and an unpinned name that are in the OriginSet', async () => {
    const blocked = await pool.withContext(
      async (context, policy) => {
        const page = await context.newPage();
        await expect(page.goto('http://10.0.0.7:9/x', { timeout: 5000 })).rejects.toThrow();
        await expect(page.goto('http://evil.test:9/x', { timeout: 5000 })).rejects.toThrow();
        return policy.blocked.map((entry) => [entry.origin, entry.reason]);
      },
      {
        originSet: new OriginSet(['http://10.0.0.7:9', 'http://evil.test:9', app.origin]),
        loopbackOnly: true,
      },
    );
    expect(blocked).toEqual([
      ['http://10.0.0.7:9', 'origin_not_allowed'],
      ['http://evil.test:9', 'origin_not_allowed'],
    ]);
  });

  it('keeps loopback literals, localhost and names pinned to loopback', async () => {
    const before = app.requests.length;
    const statuses = await pool.withContext(
      async (context) => {
        const page = await context.newPage();
        const results: (number | undefined)[] = [];
        for (const url of [
          `${app.origin}/a`,
          `http://localhost:${String(app.port)}/b`,
          `${pinnedOrigin()}/c`,
        ]) {
          results.push((await page.goto(url))?.status());
        }
        return results;
      },
      {
        originSet: new OriginSet([
          app.origin,
          `http://localhost:${String(app.port)}`,
          pinnedOrigin(),
        ]),
        loopbackOnly: true,
      },
    );
    expect(statuses).toEqual([200, 200, 200]);
    expect(app.requests.slice(before).map((r) => r.url)).toEqual(['/a', '/b', '/c']);
  });

  it('closes a WebSocket to a non-loopback host in the OriginSet', async () => {
    const result = await pool.withContext(
      async (context, policy) => {
        const page = await context.newPage();
        await page.goto(`${app.origin}/ws`);
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              const ws = new WebSocket('ws://10.0.0.7:9/socket');
              ws.onclose = () => {
                resolve();
              };
              ws.onerror = () => {
                resolve();
              };
            }),
        );
        return policy.blocked.map((entry) => entry.reason);
      },
      { originSet: new OriginSet([app.origin, 'http://10.0.0.7:9']), loopbackOnly: true },
    );
    expect(result).toContain('websocket_not_allowed');
  });
});

describe('NetworkPolicy requestGuard', () => {
  it('aborts what the guard refuses and forwards the rest', async () => {
    const seen: GuardedRequest[] = [];
    const before = app.requests.length;
    const blocked = await pool.withContext(
      async (context, policy) => {
        const page = await context.newPage();
        await page.goto(`${app.origin}/form`);
        await page
          .locator('#del')
          .evaluate((form) => {
            (form as unknown as { requestSubmit(): void }).requestSubmit();
          })
          .catch(() => undefined);
        await page.waitForTimeout(500);
        await page.goto(`${app.origin}/form`);
        await Promise.all([
          page.waitForURL(`${app.origin}/submit`).catch(() => undefined),
          page.locator('button').click(),
        ]);
        await page.goto(`${app.origin}/form`);
        await page.evaluate(async () => {
          await fetch('/fetch-hop', { method: 'PUT' }).catch(() => undefined);
        });
        return policy.blocked.map((entry) => [entry.method, new URL(entry.url).pathname]);
      },
      {
        originSet: new OriginSet([app.origin]),
        requestGuard: (request) => {
          seen.push(request);
          if (request.method === 'GET') return true;
          if (request.method === 'POST') return request.url === `${app.origin}/submit`;
          // The PUT is allowed on its first hop only: the guard sees the redirect hop too.
          return request.method === 'PUT' && request.url.endsWith('/fetch-hop');
        },
      },
    );
    const forwarded = app.requests.slice(before).map((r) => `${r.method} ${r.url}`);
    expect(forwarded).toContain('POST /submit');
    expect(forwarded).toContain('PUT /fetch-hop');
    expect(forwarded).not.toContain('POST /delete');
    expect(forwarded).not.toContain('PUT /after-hop');
    expect(blocked).toEqual(
      expect.arrayContaining([
        ['POST', '/delete'],
        ['PUT', '/fetch-hop'],
      ]),
    );
    const navigation = seen.find((r) => r.url === `${app.origin}/form`);
    expect(navigation).toMatchObject({
      method: 'GET',
      resourceType: 'document',
      isNavigation: true,
    });
  });

  it('changes nothing without the probe options', async () => {
    const before = app.requests.length;
    await pool.withContext(
      async (context) => {
        const page = await context.newPage();
        await page.goto(`${app.origin}/form`);
        await page.locator('#del').evaluate((form) => {
          (form as unknown as { requestSubmit(): void }).requestSubmit();
        });
        await page.waitForURL(`${app.origin}/delete`);
      },
      { originSet: new OriginSet([app.origin]) },
    );
    expect(app.requests.slice(before).map((r) => `${r.method} ${r.url}`)).toContain('POST /delete');
  });
});
