import { createServer, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBrowserPool, type BrowserPool } from '../../src/browser/pool.js';
import { dedicatedProbePool, probeContextOptions } from '../../src/probes/browser.js';
import { createProbeScope } from '../../src/probes/scope.js';
import { createRedactor } from '../../src/security/redactor.js';
import { sendHtml, startServer, type TestServer } from '../network/servers.js';

// The dedicated probe browser (SPEC §9.7): Chromium's own connections, which no route handler
// sees (preconnect, DNS prefetch, speculation-rules prefetch and prerender), never reach a host
// outside the probe scope. A raw TCP server on another loopback port records every connection
// attempt; the app's page points those hints at it by address and by name.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DECOY_NAME = 'decoy.verdict-probe.test';
let app: TestServer;
let decoy: Server;
let decoyPort = 0;
const connections: Socket[] = [];

function page(): string {
  const port = String(decoyPort);
  return (
    `<link rel="preconnect" href="http://127.0.0.1:${port}">` +
    `<link rel="preconnect" href="http://${DECOY_NAME}:${port}">` +
    `<link rel="dns-prefetch" href="//${DECOY_NAME}">` +
    `<link rel="preconnect" href="http://localhost:${port}">` +
    // Speculation rules fetch natively, outside the route handlers.
    '<script type="speculationrules">' +
    JSON.stringify({
      prefetch: [{ source: 'list', urls: [`http://127.0.0.1:${port}/s`] }],
      prerender: [{ source: 'list', urls: [`http://${DECOY_NAME}:${port}/r`] }],
    }) +
    '</script>' +
    '<p>preconnect page</p>'
  );
}

beforeAll(async () => {
  decoy = createServer((socket) => {
    connections.push(socket);
    socket.destroy();
  });
  await new Promise<void>((resolve) => decoy.listen(0, '127.0.0.1', resolve));
  const address = decoy.address();
  decoyPort = typeof address === 'object' && address !== null ? address.port : 0;
  app = await startServer((_req, res) => {
    sendHtml(res, page());
  });
});

afterAll(async () => {
  await app.close();
  await new Promise<void>((resolve) => {
    decoy.close(() => {
      resolve();
    });
  });
});

async function visit(pool: BrowserPool): Promise<string | null> {
  const scope = createProbeScope({
    runOrigins: [app.origin],
    managedOrigins: [app.origin],
    authorisedOrigins: new Map(),
    // The decoy name is pinned for the run (so an unisolated browser could reach it).
    hostPins: { [DECOY_NAME]: '127.0.0.1' },
  });
  const controller = new AbortController();
  try {
    return await pool.withContext(
      async (context) => {
        const tab = await context.newPage();
        await tab.goto(`${app.origin}/`);
        await tab.waitForTimeout(1_500);
        return tab.textContent('p');
      },
      probeContextOptions({
        scope,
        probe: 'reflected_xss',
        signal: controller.signal,
        redactor: createRedactor({}),
      }),
    );
  } finally {
    controller.abort();
  }
}

describe('dedicated probe browser', () => {
  it('opens no connection outside the scope for preconnect, prefetch and prerender', async () => {
    const controller = new AbortController();
    const pool = dedicatedProbePool({ [DECOY_NAME]: '127.0.0.1' }, controller.signal);
    connections.length = 0;
    try {
      expect(await visit(pool)).toBe('preconnect page');
    } finally {
      await pool.close();
      controller.abort();
    }
    expect(connections.length).toBe(0);
  });

  it('is what makes the difference: a shared browser connects natively', async () => {
    const controller = new AbortController();
    const pool = await createBrowserPool({
      workers: 1,
      headless: true,
      signal: controller.signal,
      hostPins: { [DECOY_NAME]: '127.0.0.1' },
    });
    connections.length = 0;
    try {
      expect(await visit(pool)).toBe('preconnect page');
    } finally {
      await pool.close();
      controller.abort();
    }
    expect(connections.length).toBeGreaterThan(0);
  });
});
