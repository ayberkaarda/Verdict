import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createLoopbackHealthCheck } from '../../src/orchestrator/index.js';

// The launcher probes the endpoint it owns by its loopback literal (127.0.0.1 or [::1]) while it
// publishes http://localhost:<port>; the orchestrator's health check must accept those literals
// and still refuse anything that is not loopback.

const servers: Server[] = [];

function listen(host: string): Promise<Server | null> {
  const server = createServer((_request, response) => {
    response.writeHead(204);
    response.end();
  });
  return new Promise((resolve) => {
    server.once('error', () => {
      resolve(null);
    });
    server.listen(0, host, () => {
      servers.push(server);
      resolve(server);
    });
  });
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

describe('createLoopbackHealthCheck', () => {
  it('probes http://127.0.0.1:<port>', async () => {
    const server = await listen('127.0.0.1');
    if (server === null) throw new Error('no IPv4 loopback');
    const { port } = server.address() as AddressInfo;
    const health = createLoopbackHealthCheck();
    try {
      const result = await health.check(
        `http://127.0.0.1:${String(port)}/`,
        AbortSignal.timeout(5000),
      );
      expect(result.status).toBe(204);
    } finally {
      await health.close();
    }
  });

  it('probes http://[::1]:<port> when IPv6 loopback is available', async (context) => {
    const server = await listen('::1');
    if (server === null) {
      context.skip();
      return;
    }
    const { port } = server.address() as AddressInfo;
    const health = createLoopbackHealthCheck();
    try {
      const result = await health.check(
        `http://[::1]:${String(port)}/health`,
        AbortSignal.timeout(5000),
      );
      expect(result.status).toBe(204);
    } finally {
      await health.close();
    }
  });

  it('refuses a non-loopback address', async () => {
    const health = createLoopbackHealthCheck();
    try {
      await expect(
        health.check('http://192.0.2.7:8080/', AbortSignal.timeout(5000)),
      ).rejects.toThrow(/loopback/i);
    } finally {
      await health.close();
    }
  });
});
