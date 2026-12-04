import { connect as netConnect } from 'node:net';
import type { ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isLoopbackAddress,
  OriginSet,
  SafeHttpClient,
  SafeHttpError,
  type HostResolver,
  type SafeHttpClientOptions,
  type SafeHttpConnector,
} from '../../src/network/index.js';
import { redirect, startServer, type TestServer } from './servers.js';

let app: TestServer;
let foreign: TestServer;
const clients: SafeHttpClient[] = [];

const MB = 1024 * 1024;

/** Sends a redirect whose body trickles forever, never reaching any drain limit. */
function endlessRedirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, 'content-type': 'application/octet-stream' });
  const chunk = Buffer.alloc(1);
  const timer = setInterval(() => {
    if (res.destroyed) clearInterval(timer);
    else res.write(chunk);
  }, 20);
  res.on('close', () => {
    clearInterval(timer);
  });
}

beforeAll(async () => {
  foreign = await startServer((_req, res) => {
    res.end('foreign');
  });
  app = await startServer((req, res) => {
    const path = req.url ?? '';
    if (path === '/ok') {
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'a=1' });
      res.end('hello');
    } else if (path === '/redirect-foreign') {
      redirect(res, `${foreign.origin}/landing`);
    } else if (path.startsWith('/hop/')) {
      const n = Number(path.slice('/hop/'.length));
      if (n > 0) redirect(res, `/hop/${String(n - 1)}`);
      else res.end('end');
    } else if (path === '/endless-redirect-foreign') {
      endlessRedirect(res, `${foreign.origin}/landing`);
    } else if (path === '/endless-redirect-local') {
      endlessRedirect(res, '/ok');
    } else if (path.startsWith('/endless-hop/')) {
      const n = Number(path.slice('/endless-hop/'.length));
      endlessRedirect(res, `/endless-hop/${String(n + 1)}`);
    } else if (path === '/post-redirect') {
      redirect(res, '/ok', 303);
    } else if (path === '/big-declared') {
      res.writeHead(200, { 'content-length': String(2 * MB) });
      res.end(Buffer.alloc(2 * MB));
    } else if (path === '/big-chunked') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(64 * 1024);
      let sent = 0;
      const pump = (): void => {
        while (sent < 4 * MB && !res.destroyed) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
    } else if (path === '/gzip-bomb') {
      const body = gzipSync(Buffer.alloc(5 * MB));
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': String(body.length) });
      res.end(body);
    } else if (path === '/gzip') {
      const body = gzipSync(Buffer.from('compressed hello'));
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(body);
    } else if (path === '/hang') {
      // Never answers.
    } else if (path === '/drip') {
      res.writeHead(200);
      const timer = setInterval(() => {
        if (res.destroyed) clearInterval(timer);
        else res.write('x');
      }, 50);
      res.on('close', () => {
        clearInterval(timer);
      });
    } else {
      res.end('default');
    }
  });
}, 30_000);

afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await Promise.all([app.close(), foreign.close()]);
});

function client(options: Partial<SafeHttpClientOptions> = {}): SafeHttpClient {
  const created = new SafeHttpClient({ allowedOrigins: new OriginSet([app.origin]), ...options });
  clients.push(created);
  return created;
}

async function failure(promise: Promise<unknown>): Promise<SafeHttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SafeHttpError) return error;
    throw error;
  }
  throw new Error('expected a SafeHttpError');
}

describe('isLoopbackAddress', () => {
  it.each([
    ['127.0.0.1', true],
    ['127.8.9.10', true],
    ['::1', true],
    ['[::1]', true],
    ['::ffff:127.0.0.1', true],
    ['10.0.0.1', false],
    ['203.0.113.10', false],
    ['::ffff:10.0.0.1', false],
    ['0.0.0.0', false],
    ['::', false],
    ['localhost', false],
  ])('%s -> %s', (address, expected) => {
    expect(isLoopbackAddress(address)).toBe(expected);
  });
});

describe('SafeHttpClient', () => {
  it('fetches from an allowed origin without sending cookies', async () => {
    const response = await client().get(`${app.origin}/ok`, {
      headers: { Cookie: 'session=secret' },
    });
    expect(response.status).toBe(200);
    expect(response.text()).toBe('hello');
    expect(response.headers['content-type']).toBe('text/plain');
    expect(app.requests.at(-1)?.cookie).toBeUndefined();
  });

  it('refuses an origin outside the allowed set before connecting', async () => {
    const before = foreign.requests.length;
    const error = await failure(client().get(`${foreign.origin}/x`));
    expect(error.code).toBe('origin_not_allowed');
    expect(foreign.requests.length).toBe(before);
  });

  it.each(['ftp://127.0.0.1/', 'file:///etc/passwd', 'not a url', 'http://u:p@127.0.0.1/'])(
    'refuses %j',
    async (url) => {
      expect((await failure(client().get(url))).code).toBe('invalid_url');
    },
  );

  it('refuses a redirect to a foreign origin', async () => {
    const error = await failure(client().get(`${app.origin}/redirect-foreign`));
    expect(error.code).toBe('origin_not_allowed');
    expect(foreign.requests.filter((r) => r.url === '/landing')).toHaveLength(0);
  });

  it('follows up to 3 redirects within the allowed set and records them', async () => {
    const response = await client().get(`${app.origin}/hop/3`);
    expect(response.text()).toBe('end');
    expect(response.url).toBe(`${app.origin}/hop/0`);
    expect(response.redirects).toEqual([
      `${app.origin}/hop/3`,
      `${app.origin}/hop/2`,
      `${app.origin}/hop/1`,
    ]);
  });

  it('refuses a fourth redirect', async () => {
    expect((await failure(client().get(`${app.origin}/hop/4`))).code).toBe('too_many_redirects');
  });

  it('turns a POST into a GET on 303', async () => {
    const response = await client().request({
      url: `${app.origin}/post-redirect`,
      method: 'POST',
      body: 'x=1',
    });
    expect(response.status).toBe(200);
    expect(app.requests.at(-1)).toMatchObject({ method: 'GET', url: '/ok' });
  });

  it('decodes gzip bodies', async () => {
    expect((await client().get(`${app.origin}/gzip`)).text()).toBe('compressed hello');
  });

  it('reads no body for HEAD', async () => {
    const response = await client().request({ url: `${app.origin}/gzip`, method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(0);
  });

  describe('size caps', () => {
    it('refuses a declared length over the cap', async () => {
      const error = await failure(
        client({ maxResponseBytes: MB }).get(`${app.origin}/big-declared`),
      );
      expect(error.code).toBe('response_too_large');
    });

    it('aborts a streamed body at the cap', async () => {
      const error = await failure(
        client({ maxResponseBytes: MB }).get(`${app.origin}/big-chunked`),
      );
      expect(error.code).toBe('response_too_large');
    });

    it('caps the decompressed size', async () => {
      const error = await failure(client({ maxResponseBytes: MB }).get(`${app.origin}/gzip-bomb`));
      expect(error.code).toBe('response_too_large');
    });

    it('accepts a body under a per-request cap', async () => {
      const response = await client().get(`${app.origin}/big-chunked`, {
        maxResponseBytes: 5 * MB,
      });
      expect(response.body.length).toBe(4 * MB);
    });
  });

  describe('time caps', () => {
    it('times out a server that never answers', async () => {
      const start = Date.now();
      const error = await failure(client({ timeoutMs: 300 }).get(`${app.origin}/hang`));
      expect(error.code).toBe('timeout');
      expect(Date.now() - start).toBeLessThan(3000);
    });

    it('times out a body that never ends', async () => {
      const start = Date.now();
      const error = await failure(client({ timeoutMs: 400 }).get(`${app.origin}/drip`));
      expect(error.code).toBe('timeout');
      expect(Date.now() - start).toBeLessThan(3000);
    });

    it('reports a caller abort', async () => {
      const controller = new AbortController();
      const pending = client().get(`${app.origin}/hang`, { signal: controller.signal });
      controller.abort();
      expect((await failure(pending)).code).toBe('aborted');
    });
  });

  describe('redirect bodies', () => {
    // Each redirect body never ends: a client that drains it before looking at `Location`
    // runs into its timeout instead of the redirect decision.
    it('refuses a disallowed redirect from its headers alone', async () => {
      const start = Date.now();
      const error = await failure(
        client({ timeoutMs: 5000, maxResponseBytes: 1024 }).get(
          `${app.origin}/endless-redirect-foreign`,
        ),
      );
      expect(error.code).toBe('origin_not_allowed');
      expect(Date.now() - start).toBeLessThan(2500);
    });

    it('refuses a redirect over the limit from its headers alone', async () => {
      const start = Date.now();
      const error = await failure(
        client({ timeoutMs: 5000, maxResponseBytes: 1024 }).get(`${app.origin}/endless-hop/0`),
      );
      expect(error.code).toBe('too_many_redirects');
      expect(Date.now() - start).toBeLessThan(2500);
    });

    it('follows an allowed redirect without reading its body', async () => {
      const start = Date.now();
      const response = await client({ timeoutMs: 5000, maxResponseBytes: 1024 }).get(
        `${app.origin}/endless-redirect-local`,
      );
      expect(response.text()).toBe('hello');
      expect(Date.now() - start).toBeLessThan(2500);
    });
  });

  describe('connected address', () => {
    const resolveTo =
      (address: string): HostResolver =>
      () =>
        Promise.resolve([{ address, family: 4 }]);

    it('refuses a *.localhost name that resolves to a non-loopback address', async () => {
      const before = app.requests.length;
      const http = client({
        allowedOrigins: new OriginSet([`http://app.localhost:${String(app.port)}`]),
        resolveHost: resolveTo('203.0.113.10'),
      });
      const error = await failure(http.get(`http://app.localhost:${String(app.port)}/ok`));
      expect(error.code).toBe('address_not_allowed');
      expect(app.requests.length).toBe(before);
    });

    it('accepts a *.localhost name that resolves to loopback', async () => {
      const http = client({
        allowedOrigins: new OriginSet([`http://app.localhost:${String(app.port)}`]),
        resolveHost: resolveTo('127.0.0.1'),
      });
      const response = await http.get(`http://app.localhost:${String(app.port)}/ok`);
      expect(response.text()).toBe('hello');
      expect(app.requests.at(-1)?.headers.host).toBe(`app.localhost:${String(app.port)}`);
    });

    it('refuses any non-loopback address for a loopback-only caller', async () => {
      const http = client({
        allowedOrigins: new OriginSet([
          `http://models.example:${String(app.port)}`,
          'http://203.0.113.10:80',
        ]),
        loopbackOnly: true,
        resolveHost: resolveTo('203.0.113.10'),
      });
      expect((await failure(http.get(`http://models.example:${String(app.port)}/`))).code).toBe(
        'address_not_allowed',
      );
      expect((await failure(http.get('http://203.0.113.10/'))).code).toBe('address_not_allowed');
    });

    it('destroys a socket whose connected peer is not loopback before dispatch', async () => {
      // DNS says loopback; the socket says otherwise. Only the connected-peer check catches it.
      const sockets: { destroyed: boolean }[] = [];
      const lying: SafeHttpConnector = (options, callback) => {
        const socket = netConnect({ host: '127.0.0.1', port: Number(options.port) });
        sockets.push(socket);
        socket.once('connect', () => {
          Object.defineProperty(socket, 'remoteAddress', { value: '203.0.113.10' });
          callback(null, socket);
        });
        socket.once('error', (error) => {
          callback(error, null);
        });
      };
      const before = app.requests.length;
      const http = client({
        allowedOrigins: new OriginSet([`http://app.localhost:${String(app.port)}`]),
        resolveHost: resolveTo('127.0.0.1'),
        createConnector: () => lying,
      });
      const error = await failure(http.get(`http://app.localhost:${String(app.port)}/ok`));
      expect(error.code).toBe('address_not_allowed');
      expect(sockets.length).toBeGreaterThan(0);
      expect(sockets.every((socket) => socket.destroyed)).toBe(true);
      expect(app.requests.length).toBe(before);
    });

    it('control: the same connector with a loopback peer is used for the request', async () => {
      let connections = 0;
      const honest: SafeHttpConnector = (options, callback) => {
        connections += 1;
        const socket = netConnect({ host: '127.0.0.1', port: Number(options.port) });
        socket.once('connect', () => {
          callback(null, socket);
        });
        socket.once('error', (error) => {
          callback(error, null);
        });
      };
      const http = client({
        allowedOrigins: new OriginSet([`http://app.localhost:${String(app.port)}`]),
        resolveHost: resolveTo('127.0.0.1'),
        createConnector: () => honest,
      });
      expect((await http.get(`http://app.localhost:${String(app.port)}/ok`)).text()).toBe('hello');
      expect(connections).toBe(1);
    });
  });
});
