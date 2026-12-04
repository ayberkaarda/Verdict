import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { acceptsConnection, pinLoopbackHost } from '../../src/orchestrator/run-helpers.js';

describe('pinLoopbackHost', () => {
  it('pins the first verified address that accepts a connection on the attach port', async () => {
    // `localhost` often resolves to ::1 first while a dev server listens on 127.0.0.1 only.
    const tried: string[] = [];
    const pin = await pinLoopbackHost(
      'localhost',
      () => Promise.resolve(['::1', '127.0.0.1']),
      (address) => {
        tried.push(address);
        return Promise.resolve(address === '127.0.0.1');
      },
    );
    expect(pin).toEqual({ kind: 'pinned', host: 'localhost', address: '127.0.0.1' });
    expect(tried).toEqual(['::1', '127.0.0.1']);
  });

  it('keeps the first address when none accepts, and never probes a single answer', async () => {
    const tried: string[] = [];
    const accepts = (address: string): Promise<boolean> => {
      tried.push(address);
      return Promise.resolve(false);
    };
    expect(
      await pinLoopbackHost('localhost', () => Promise.resolve(['::1', '127.0.0.1']), accepts),
    ).toEqual({ kind: 'pinned', host: 'localhost', address: '::1' });
    tried.length = 0;
    expect(
      await pinLoopbackHost('app.localhost', () => Promise.resolve(['127.0.0.1']), accepts),
    ).toEqual({ kind: 'pinned', host: 'app.localhost', address: '127.0.0.1' });
    expect(tried).toEqual([]);
  });

  it('probes a listening and a closed port', async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      expect(await acceptsConnection('127.0.0.1', port, 2_000)).toBe(true);
    } finally {
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
    expect(await acceptsConnection('127.0.0.1', port, 2_000)).toBe(false);
  });
});
