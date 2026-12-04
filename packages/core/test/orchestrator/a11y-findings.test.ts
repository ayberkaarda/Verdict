import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { findings } from '../../src/db/schema.js';
import { createDefaultStages, RunOrchestrator } from '../../src/orchestrator/index.js';
import { collect, fakeBrowser, fakePage, fakeStages, makeDataDir, memoryDb } from './fakes.js';

// Quick mode turns the crawler's axe results into a11y findings (SPEC §3.2, §7): one `finding`
// per page with serious or critical violations, axe counts in `page_discovered`, and the
// violations in the score.

const GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
const PAGES: Readonly<Record<string, string>> = {
  '/': '<main><h1>Home</h1><a href="/about">About</a></main>',
  '/about': `<main><h1>About</h1><img src="${GIF}"><a href="/">Home</a></main>`,
};

function startSite(): Promise<Server> {
  const server = createServer((request, response) => {
    const body = PAGES[new URL(request.url ?? '/', 'http://x').pathname];
    response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Site</title></head><body>${body ?? 'missing'}</body></html>`,
    );
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      resolve(server);
    }),
  );
}

let db: DatabaseService;
let data: ReturnType<typeof makeDataDir>;

beforeEach(() => {
  db = memoryDb();
  data = makeDataDir();
});

afterEach(() => {
  db.close();
  data.cleanup();
});

function findingsOf(events: readonly RunEvent[]) {
  return events.flatMap((event) => (event.type === 'finding' ? [event.finding] : []));
}

describe('RunOrchestrator: a11y signal', () => {
  it('reports an image without alt text as an a11y finding (headless Chromium)', async () => {
    const server = await startSite();
    try {
      const { port } = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${String(port)}`;
      const orchestrator = new RunOrchestrator({
        db,
        dataDir: data.dir,
        stages: createDefaultStages({ db }),
        workers: 1,
      });
      const { events, listener } = collect();
      const handle = await orchestrator.start(
        { target: { kind: 'attach', url: `${origin}/` }, mode: 'quick' },
        listener,
      );
      const summary = await handle.done;
      expect(summary.status).toBe('completed');

      const about = events.find(
        (event) => event.type === 'page_discovered' && event.url === `${origin}/about`,
      );
      expect(about).toMatchObject({ type: 'page_discovered', axe: { status: 'ok' } });
      if (about?.type !== 'page_discovered' || about.axe === undefined) throw new Error('no axe');
      expect(about.axe.critical + about.axe.serious).toBeGreaterThan(0);
      const home = events.find(
        (event) => event.type === 'page_discovered' && event.url === `${origin}/`,
      );
      expect(home).toMatchObject({ axe: { status: 'ok', critical: 0, serious: 0 } });

      const reported = findingsOf(events);
      expect(reported).toHaveLength(1);
      const [finding] = reported;
      expect(finding).toMatchObject({
        category: 'a11y',
        source: 'scanner',
        runId: handle.runId,
        target: `${origin}/about`,
        pageId: expect.any(String) as unknown,
      });
      expect(['critical', 'high', 'medium']).toContain(finding?.severity);
      expect(finding?.title).toContain('/about');
      expect(finding?.observations.map((observation) => observation.text).join('\n')).toMatch(
        /image-alt/,
      );
      expect(finding?.ruleId).toContain('image-alt');

      const stored = db.db.select().from(findings).where(eq(findings.runId, handle.runId)).all();
      expect(stored.map((row) => row.id)).toEqual([finding?.id]);
      expect(summary.score?.a11y).toBeLessThan(1);
    } finally {
      server.close();
    }
  }, 120_000);

  it('maps axe impact to severity and scores pages without waiting for a test', async () => {
    const browser = fakeBrowser({
      pages: [
        fakePage('http://localhost:3000/'),
        fakePage('http://localhost:3000/contact', {
          index: 1,
          depth: 1,
          axe: {
            status: 'ok',
            scanSucceeded: true,
            violations: [
              { ruleId: 'color-contrast', impact: 'serious', nodes: 3 },
              { ruleId: 'region', impact: 'moderate', nodes: 1 },
            ],
            byImpact: { minor: 0, moderate: 1, serious: 1, critical: 0 },
          },
        }),
        fakePage('http://localhost:3000/minor', {
          index: 2,
          depth: 1,
          axe: {
            status: 'ok',
            scanSucceeded: true,
            violations: [{ ruleId: 'region', impact: 'moderate', nodes: 1 }],
            byImpact: { minor: 0, moderate: 1, serious: 0, critical: 0 },
          },
        }),
      ],
      // Specs never finish within the run: only the crawl can move the score.
      specDelayMs: 60_000,
    });
    const { stages } = fakeStages(browser.stage);
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages,
      phaseBudgets: { runMs: 1_000 },
    });
    const { events, listener } = collect();
    const handle = await orchestrator.start(
      { target: { kind: 'attach', url: 'http://localhost:3000/' } },
      listener,
    );
    await handle.done;

    const reported = findingsOf(events);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      severity: 'medium',
      target: 'http://localhost:3000/contact',
      ruleId: 'color-contrast',
    });
    expect(reported[0]?.observations).toHaveLength(1);
    expect(reported[0]?.observations[0]?.text).toContain('color-contrast');
    // The score that follows the finding already counts it, before any test has finished.
    const findingAt = events.findIndex((event) => event.type === 'finding');
    const scoreAt = events.findIndex(
      (event, index) => index > findingAt && event.type === 'score_updated',
    );
    const firstTest = events.findIndex((event) => event.type === 'test_finished');
    expect(scoreAt).toBeGreaterThan(findingAt);
    expect(firstTest === -1 || scoreAt < firstTest).toBe(true);
    const scored = events[scoreAt];
    expect(scored?.type === 'score_updated' ? scored.score.a11y : null).toBeCloseTo(0.95);
  }, 30_000);
});
