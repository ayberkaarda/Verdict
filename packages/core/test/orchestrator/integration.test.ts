import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { RunEvent } from '@verdict/shared';
import { createDefaultStages, RunOrchestrator } from '../../src/orchestrator/index.js';
import { makeDataDir, memoryDb } from './fakes.js';

// The real pipeline (analysis, launch through CommandPolicy, headless Chromium) against the
// installed vite-express fixture. Opt-in: it needs the fixture's dependencies and Chromium.
const enabled = process.env['VERDICT_INTEGRATION'] === '1';
const fixture = fileURLToPath(new URL('../../../../fixtures/vite-express', import.meta.url));

describe.runIf(enabled)('RunOrchestrator integration (fixtures/vite-express)', () => {
  it('discovers, launches, crawls and smoke-tests the fixture within 90 s', async () => {
    const db = memoryDb();
    const data = makeDataDir();
    try {
      const orchestrator = new RunOrchestrator({
        db,
        dataDir: data.dir,
        stages: createDefaultStages({ db }),
      });
      const events: RunEvent[] = [];
      const started = Date.now();
      const handle = await orchestrator.start(
        { target: { kind: 'managed', projectPath: fixture }, trustWorkspace: true },
        (event) => events.push(event),
      );
      const summary = await handle.done;
      const elapsed = Date.now() - started;
      console.info(JSON.stringify({ elapsed, summary }, null, 2));

      expect(summary.status).toBe('completed');
      expect(summary.pages.length).toBeGreaterThan(0);
      expect(summary.tests.total).toBeGreaterThan(0);
      expect(summary.score).not.toBeNull();
      expect(elapsed).toBeLessThan(90_000);
      expect(summary.metrics.firstDiagnosticMs ?? Infinity).toBeLessThan(30_000);
    } finally {
      db.close();
      data.cleanup();
    }
  }, 120_000);
});

const PAGES: Readonly<Record<string, string>> = {
  '/': '<a href="/about">About</a> <a href="/broken">Broken</a>',
  '/about': '<h1>About</h1><a href="/">Home</a>',
  '/broken': '<script>throw new Error("seeded page error")</script>',
};

function startSite(): Promise<Server> {
  const server = createServer((request, response) => {
    const body = PAGES[new URL(request.url ?? '/', 'http://x').pathname];
    response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(
      `<!doctype html><html lang="en"><head><title>t</title></head><body>${body ?? 'missing'}</body></html>`,
    );
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      resolve(server);
    }),
  );
}

describe.runIf(enabled)('RunOrchestrator integration (attach, headless Chromium)', () => {
  it('crawls an attached app and reports the throwing page', async () => {
    const server = await startSite();
    const db = memoryDb();
    const data = makeDataDir();
    try {
      const { port } = server.address() as AddressInfo;
      const orchestrator = new RunOrchestrator({
        db,
        dataDir: data.dir,
        stages: createDefaultStages({ db }),
      });
      const handle = await orchestrator.start({
        target: { kind: 'attach', url: `http://127.0.0.1:${String(port)}/` },
      });
      const summary = await handle.done;
      console.info(
        JSON.stringify({
          tests: summary.tests,
          pages: summary.pages,
          score: summary.score,
          metrics: summary.metrics,
        }),
      );
      expect(summary.status).toBe('completed');
      expect(summary.partial).toBe(false);
      expect(summary.pages.map((page) => new URL(page.url).pathname).sort()).toEqual([
        '/',
        '/about',
        '/broken',
      ]);
      expect(summary.tests).toMatchObject({ total: 3, passed: 2, failed: 1 });
      expect(summary.score?.stability).toBeLessThan(1);
    } finally {
      db.close();
      data.cleanup();
      server.close();
    }
  }, 120_000);
});
