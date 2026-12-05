// Visual regression in runs (SPEC §9.5, PHASES Phase 4): kept pages are captured and compared with
// their baseline; the first capture is the baseline; a seeded change gives a `visual` finding owned
// by the page with its diff image as `visual_diff` evidence; approving it silences the next run,
// still after the approving run is deleted; the finding round-trips persistence and JSON export.
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { RunEvent, RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { findingMapper } from '../../src/db/mappers/index.js';
import { evidence, findings, runs } from '../../src/db/schema.js';
import { createEngineHandlers } from '../../src/engine/handlers.js';
import { EvidenceWriter } from '../../src/browser/evidence.js';
import { RunOrchestrator, type BrowserStage } from '../../src/orchestrator/index.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { fakeBrowser, fakePage, fakeStages, makeDataDir, makeProject, memoryDb } from './fakes.js';

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(async () => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  await new WorkspaceTrustStore(db).grant(project.root);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  project.cleanup();
  data.cleanup();
});

const ORIGIN = 'http://localhost:3000';
const pages = [fakePage(`${ORIGIN}/`), fakePage(`${ORIGIN}/cart`, { index: 1, depth: 1 })];

/** A 64x40 PNG; with `banner` its top half turns yellow (the seeded change on /cart). */
function screenshot(banner: boolean): Buffer {
  const png = new PNG({ width: 64, height: 40 });
  for (let y = 0; y < 40; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const at = (y * 64 + x) * 4;
      const yellow = banner && y < 20;
      png.data[at] = yellow ? 250 : 30;
      png.data[at + 1] = yellow ? 210 : 60;
      png.data[at + 2] = yellow ? 20 : 120;
      png.data[at + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

let visualChange = false;
let captures: string[] = [];

function stage(): BrowserStage {
  const base = fakeBrowser({ pages }).stage;
  return {
    ...base,
    captureVisual: (_pool, capture) => {
      captures.push(new URL(capture.url).pathname);
      if (!capture.originSet.has(capture.url)) return Promise.resolve(null);
      return Promise.resolve(screenshot(visualChange && capture.url.endsWith('/cart')));
    },
  };
}

async function run(visualMs?: number): Promise<{ summary: RunSummary; events: RunEvent[] }> {
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages: fakeStages(stage()).stages,
    workers: 2,
    phaseBudgets: { reportMs: 500, ...(visualMs === undefined ? {} : { visualMs }) },
  });
  const events: RunEvent[] = [];
  const handle = await orchestrator.start(
    { target: { kind: 'managed', projectPath: project.root } },
    (event) => events.push(event),
  );
  return { summary: await handle.done, events };
}

function visualFindings(events: readonly RunEvent[]) {
  return events.flatMap((event) =>
    event.type === 'finding' && event.finding.source === 'visual' ? [event.finding] : [],
  );
}

describe('visual regression of kept pages', () => {
  it('reports a seeded change, and an approved baseline silences it even after its run is gone', async () => {
    visualChange = false;
    captures = [];
    // Run 1: the smoke specs pass and become kept; nothing is kept yet, so nothing is captured.
    const first = await run();
    expect(first.summary.status).toBe('completed');
    expect(first.summary.visual).toBeUndefined();
    expect(captures).toEqual([]);

    // Run 2: the kept pages get their first baseline.
    const second = await run();
    expect(second.summary.visual).toEqual({
      checked: 2,
      baselinesCreated: 2,
      changed: 0,
      notCaptured: 0,
    });
    expect(visualFindings(second.events)).toEqual([]);

    // Run 3: the seeded CSS change on /cart.
    visualChange = true;
    const third = await run();
    expect(third.summary.visual).toMatchObject({ checked: 2, changed: 1 });
    const [finding] = visualFindings(third.events);
    expect(finding).toMatchObject({
      source: 'visual',
      category: 'visual',
      target: '/cart',
      resultId: null,
    });
    const cartPage = db.db
      .select()
      .from(findings)
      .where(eq(findings.id, finding?.id ?? ''))
      .get();
    expect(cartPage?.pageId).toBe(finding?.pageId);
    const diffId = finding?.observations[0]?.evidenceIds[0] ?? '';
    const diff = db.db.select().from(evidence).where(eq(evidence.id, diffId)).get();
    expect(diff).toMatchObject({
      kind: 'visual_diff',
      ownerKind: 'page',
      ownerId: finding?.pageId,
    });
    expect(third.summary.findings?.some((entry) => entry.source === 'visual')).toBe(true);

    // Persistence and JSON export round-trip.
    const stored = findingMapper.fromRow(cartPage ?? ({} as never));
    expect(stored).toMatchObject({ source: 'visual', target: '/cart' });
    const handlers = createEngineHandlers({ db, runs: { dataDir: data.dir } });
    const exported = await handlers['engine.runs.export']({ runId: third.summary.runId });
    expect(exported?.findings.some((entry) => entry.source === 'visual')).toBe(true);
    expect(exported?.evidence.find((entry) => entry.id === diffId)?.name).toMatch(
      /^visual\/.+\.diff\.png$/,
    );

    // The images the UI shows, then the approval.
    const review = { findingId: finding?.id ?? '', runId: third.summary.runId };
    const stale = { ...review, runId: second.summary.runId };
    await expect(handlers['engine.visual.approve'](stale)).resolves.toMatchObject({
      ok: false, code: 'not_found',
    });
    await expect(handlers['engine.visual.images']({ ...stale, kind: 'candidate' })).resolves.toEqual({
      found: false, image: null,
    });
    const loadImage = (kind: 'baseline' | 'candidate' | 'diff') =>
      handlers['engine.visual.images']({ ...review, kind });
    expect(await loadImage('baseline')).toMatchObject({
      found: true,
      image: { mimeType: 'image/png' },
    });
    expect(await loadImage('candidate')).toMatchObject({
      image: { base64: screenshot(true).toString('base64') },
    });
    expect((await loadImage('diff')).image).not.toBeNull();
    if (diff === undefined) throw new Error('missing diff');
    const oversized = Buffer.alloc(6 * 1024 * 1024);
    screenshot(true).copy(oversized);
    await writeFile(diff.pathOrJson, oversized);
    await expect(loadImage('diff')).resolves.toEqual({ found: true, image: null });
    const approved = await handlers['engine.visual.approve'](review);
    expect(approved.ok).toBe(true);

    // Run 4: the approved image is the baseline: no finding.
    const fourth = await run();
    expect(fourth.summary.visual).toMatchObject({ checked: 2, changed: 0 });
    expect(visualFindings(fourth.events)).toEqual([]);

    // The approving run is deleted, folder included; the baseline lives outside it.
    db.db.delete(runs).where(eq(runs.id, third.summary.runId)).run();
    await rm(join(data.dir, 'runs', third.summary.runId), { recursive: true, force: true });
    const fifth = await run();
    expect(fifth.summary.visual).toMatchObject({ checked: 2, changed: 0, baselinesCreated: 0 });
    expect(visualFindings(fifth.events)).toEqual([]);
  }, 60_000);

  it('reports an unfinished visual write as partial and commits no late finding', async () => {
    visualChange = false;
    await run();
    await run();
    visualChange = true;
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-invoked below with the spied receiver via `.call(this, ...)`.
    const original = EvidenceWriter.prototype.write;
    const write: { pending?: Promise<string> } = {};
    vi.spyOn(EvidenceWriter.prototype, 'write').mockImplementation(
      function (this: EvidenceWriter, segments, contents) {
        if (!segments[0]?.endsWith('.diff.png')) return original.call(this, segments, contents);
        const pending = blocked.then(() => original.call(this, segments, contents));
        write.pending = pending;
        return pending;
      },
    );
    const finished = run(500);
    const timeout = setTimeout(release, 2_500);
    try {
      const { summary, events } = await finished;
      expect(write.pending).toBeDefined();
      expect(summary.partial).toBe(true);
      expect(summary.visual).toMatchObject({ changed: 0, notCaptured: 1 });
      release();
      await write.pending;
      expect(visualFindings(events)).toEqual([]);
      expect(db.db.select().from(evidence).where(eq(evidence.kind, 'visual_diff')).all()).toEqual([]);
    } finally {
      clearTimeout(timeout);
      release();
      await write.pending;
    }
  }, 30_000);

  it('refuses to approve a finding that is not visual or unknown', async () => {
    const handlers = createEngineHandlers({ db, runs: { dataDir: data.dir } });
    await expect(
      handlers['engine.visual.approve']({ findingId: 'nope', runId: 'run' }),
    ).resolves.toMatchObject({ ok: false, code: 'not_found' });
    await expect(
      handlers['engine.visual.images']({ findingId: 'nope', runId: 'run', kind: 'diff' }),
    ).resolves.toEqual({ found: false, image: null });
  });
});
