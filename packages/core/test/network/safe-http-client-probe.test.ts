import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OriginSet, SafeHttpClient, SafeHttpError } from '../../src/network/index.js';
import { redirect, startServer, type TestServer } from './servers.js';

// The probe opt-ins of SafeHttpClient (SPEC §9.7): `allowCookieHeader`, `allowedMethods` and a
// request's `redirect: 'manual'`. The defaults stay as they were.

let app: TestServer;
let target: TestServer;
const clients: SafeHttpClient[] = [];

function client(options: Partial<ConstructorParameters<typeof SafeHttpClient>[0]> = {}) {
  const created = new SafeHttpClient({
    allowedOrigins: new OriginSet([app.origin, target.origin]),
    ...options,
  });
  clients.push(created);
  return created;
}

beforeAll(async () => {
  target = await startServer((_req, res) => {
    res.end('target');
  });
  app = await startServer((req, res) => {
    const path = req.url ?? '';
    if (path === '/to-target') redirect(res, `${target.origin}/landing`, 302);
    else if (path === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(4096));
    } else res.end('ok');
  });
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await Promise.all([app.close(), target.close()]);
});

const lastCookie = (server: TestServer): string | undefined => server.requests.at(-1)?.cookie;

describe('SafeHttpClient probe options', () => {
  it('drops a caller Cookie header by default', async () => {
    await client().get(`${app.origin}/plain`, { headers: { cookie: 'sid=secret' } });
    expect(lastCookie(app)).toBeUndefined();
  });

  it('keeps the caller Cookie header with allowCookieHeader', async () => {
    await client({ allowCookieHeader: true }).get(`${app.origin}/plain`, {
      headers: { cookie: 'sid=secret' },
    });
    expect(lastCookie(app)).toBe('sid=secret');
  });

  it('refuses a method outside allowedMethods before connecting', async () => {
    const before = app.requests.length;
    const probe = client({ allowedMethods: ['GET', 'HEAD'] });
    await expect(
      probe.request({ url: `${app.origin}/plain`, method: 'DELETE' }),
    ).rejects.toMatchObject({ code: 'method_not_allowed' });
    await expect(
      probe.request({ url: `${app.origin}/plain`, method: 'POST', body: 'a=1' }),
    ).rejects.toBeInstanceOf(SafeHttpError);
    await expect(
      probe.stream({
        url: `${app.origin}/plain`,
        method: 'PUT',
        deadlineMs: 1000,
        idleTimeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: 'method_not_allowed' });
    expect(app.requests.length).toBe(before);
    expect((await probe.request({ url: `${app.origin}/plain`, method: 'HEAD' })).status).toBe(200);
  });

  it('allows every method without allowedMethods', async () => {
    const response = await client().request({ url: `${app.origin}/plain`, method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(app.requests.at(-1)?.method).toBe('DELETE');
  });

  it('returns the 3xx with manual redirects and never contacts the Location', async () => {
    const before = target.requests.length;
    const response = await client().request({ url: `${app.origin}/to-target`, redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers['location']).toBe(`${target.origin}/landing`);
    expect(response.text()).toBe('');
    expect(response.redirects).toEqual([]);
    expect(target.requests.length).toBe(before);
  });

  it('still follows redirects by default', async () => {
    const response = await client().get(`${app.origin}/to-target`);
    expect(response.status).toBe(200);
    expect(response.text()).toBe('target');
  });

  it('cuts a body at the cap when asked to truncate, and refuses it otherwise', async () => {
    const response = await client().request({
      url: `${app.origin}/big`,
      maxResponseBytes: 100,
      truncate: true,
    });
    expect(response.text()).toHaveLength(100);
    expect(response.truncated).toBe(true);
    await expect(
      client().request({ url: `${app.origin}/big`, maxResponseBytes: 100 }),
    ).rejects.toMatchObject({ code: 'response_too_large' });
  });
});
