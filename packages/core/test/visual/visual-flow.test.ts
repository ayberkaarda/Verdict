import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FindingSchema, RunExportSchema } from '@verdict/shared';
import { EvidenceWriter } from '../../src/browser/evidence.js';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { findingMapper } from '../../src/db/mappers/index.js';
import { findings, runs } from '../../src/db/schema.js';
import { OriginSet } from '../../src/network/index.js';
import { RunStore } from '../../src/orchestrator/run-store.js';
import { exportRun } from '../../src/report/index.js';
import { createRedactor } from '../../src/security/redactor.js';
import {
  approveBaseline,
  BaselineImageError,
  buildVisualFinding,
  captureVisual,
  compareWithBaseline,
  getBaseline,
  isPng,
  type VisualCheckResult,
} from '../../src/visual/index.js';
import { html, startServer, type TestServer } from '../browser/servers.js';

// The visual-regression flow end to end on a small local page in headless Chromium: first run
// creates the baseline, an unchanged page is silent, a seeded CSS change is a page-owned `visual`
// finding with diff evidence, approval silences it, and the approval outlives its run.

const VIEWPORT = { width: 640, height: 400 };
const PAGE_PATH = '/cart';

/** When true the page carries the seeded CSS change: a tall coloured banner. */
let seededChange = false;

function cartHtml(): string {
  const banner = seededChange
    ? 'background:#ffd23f;height:160px;'
    : 'background:#ffffff;height:40px;';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Cart</title>
<style>body{margin:0;font-family:sans-serif}.banner{${banner}}
@keyframes spin{to{transform:rotate(360deg)}}.spinner{width:20px;height:20px;background:#333;animation:spin 1s linear infinite}</style>
</head><body><div class="banner"></div><main><h1>Cart</h1><p>Your cart is empty.</p>
<div class="spinner"></div><input id="q" autofocus value="caret"><input type="password" value="hunter2"></main></body></html>`;
}

let browser: Browser;
let server: TestServer;
let page: Page;
let base: string;
let dataDir: string;
let db: DatabaseService;
let store: RunStore;
let projectId: string;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  server = await startServer({
    [PAGE_PATH]: (_req, res) => {
      html(res, cartHtml());
    },
  });
}, 60_000);

afterAll(async () => {
  await browser.close();
  await server.close();
});

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'verdict-visual-'));
  dataDir = join(base, 'data');
  db = createDatabase({ filePath: ':memory:' });
  store = new RunStore(db);
  projectId = store.ensureProject('/work/visual-shop', 'shop', 1).id;
  seededChange = false;
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  page = await context.newPage();
});

afterEach(async () => {
  await page.context().close();
  db.close();
  rmSync(base, { recursive: true, force: true });
});

function newRun(id: string): { runId: string; pageId: string } {
  store.createRun({
    id,
    projectId,
    target: { kind: 'managed', projectPath: '/work/visual-shop' },
    mode: 'standard',
    startedAt: Date.now(),
  });
  const pageId = store.insertPage(id, {
    url: `${server.origin}${PAGE_PATH}`,
    documentStatus: 200,
    pageErrors: 0,
    consoleErrors: 0,
    httpErrorResponses: 0,
    transportFailures: 0,
    axeStatus: 'ok',
    axeViolations: [],
    lcpMs: null,
    cls: null,
    ttfbMs: null,
    screenshotPath: null,
  });
  return { runId: id, pageId };
}

async function capture(): Promise<Buffer> {
  await page.goto(`${server.origin}${PAGE_PATH}`);
  const png = await captureVisual(page, {
    originSet: new OriginSet([server.origin]),
    viewport: VIEWPORT,
    timeoutMs: 10_000,
  });
  if (png === null) throw new Error('capture failed');
  return png;
}

async function check(runId: string, pageId: string): Promise<VisualCheckResult> {
  return compareWithBaseline(db, dataDir, {
    projectId,
    pagePath: PAGE_PATH,
    viewport: VIEWPORT,
    runId,
    pageId,
    png: await capture(),
  });
}

describe('captureVisual', () => {
  it('takes identical PNGs of an unchanged page at the fixed viewport', async () => {
    const first = await capture();
    const second = await capture();
    expect(isPng(first)).toBe(true);
    expect(first.readUInt32BE(16)).toBe(VIEWPORT.width);
    expect(first.readUInt32BE(20)).toBe(VIEWPORT.height);
    expect(second.equals(first)).toBe(true);
  }, 30_000);

  it('never captures a page outside the OriginSet', async () => {
    await page.goto(`${server.origin}${PAGE_PATH}`);
    const png = await captureVisual(page, {
      originSet: new OriginSet(['http://127.0.0.1:1']),
      timeoutMs: 5_000,
    });
    expect(png).toBeNull();
  }, 30_000);
});

describe('compareWithBaseline', () => {
  it('creates the baseline on the first run and stays silent on an identical page', async () => {
    const run1 = newRun('run-1');
    const first = await check(run1.runId, run1.pageId);
    expect(first.status).toBe('baseline_created');
    const baseline = getBaseline(db, { projectId, pagePath: PAGE_PATH, viewport: VIEWPORT });
    expect(baseline?.approvedRunId).toBe('run-1');
    expect(baseline?.imagePath).toBe(`baselines/${projectId}/${baseline?.id ?? ''}.png`);

    const run2 = newRun('run-2');
    const second = await check(run2.runId, run2.pageId);
    expect(second).toMatchObject({ status: 'unchanged', ratio: 0 });
    expect(existsSync(join(dataDir, 'runs', 'run-2', 'visual'))).toBe(false);
  }, 60_000);

  it('reports a seeded CSS change as a page-owned finding, silenced by approval even after the run is deleted', async () => {
    const run1 = newRun('run-1');
    await check(run1.runId, run1.pageId);

    // Seeded change: a page-owned medium finding with its diff image as evidence.
    seededChange = true;
    const run2 = newRun('run-2');
    const changed = await check(run2.runId, run2.pageId);
    if (changed.status !== 'changed') throw new Error(`expected a change, got ${changed.status}`);
    expect(changed.severity).toBe('medium');
    expect(changed.sizeMismatch).toBe(false);
    expect(isPng(readFileSync(changed.diffImagePath))).toBe(true);
    expect(changed.diffImagePath).toContain(join('runs', 'run-2', 'visual'));
    const [diffEvidenceId] = store.insertEvidence('run-2', 'page', run2.pageId, [
      { kind: 'visual_diff', pathOrJson: changed.diffImagePath },
    ]);
    const finding = buildVisualFinding({
      runId: 'run-2',
      pageId: run2.pageId,
      pagePath: PAGE_PATH,
      result: changed,
      diffEvidenceId: diffEvidenceId ?? '',
    });
    expect(FindingSchema.parse(finding)).toEqual(finding);
    store.insertFinding(finding);

    // Round trip through persistence and the JSON export.
    const row = db.db.select().from(findings).where(eq(findings.id, finding.id)).get();
    expect(row).toBeDefined();
    if (row !== undefined) expect(findingMapper.fromRow(row)).toEqual(finding);
    const document = exportRun(db, 'run-2', {
      redactor: createRedactor({}),
      engineVersion: '0.0.0',
      now: 1,
    });
    expect(RunExportSchema.parse(document)).toEqual(document);
    expect(document?.findings).toEqual([
      expect.objectContaining({
        id: finding.id,
        source: 'visual',
        pageId: run2.pageId,
        resultId: null,
        severity: 'medium',
      }),
    ]);
    expect(document?.evidence.map((item) => [item.kind, item.name])).toContainEqual([
      'visual_diff',
      `visual/${run2.pageId}-640x400.diff.png`,
    ]);

    // Without approval the next run reports it again.
    const run3 = newRun('run-3');
    expect((await check(run3.runId, run3.pageId)).status).toBe('changed');

    // The persisted candidate can replace the baseline by approval even if its image is lost.
    rmSync(join(dataDir, changed.baseline.imagePath));
    const approved = await approveBaseline(db, { findingId: finding.id }, dataDir);
    expect(approved.approvedRunId).toBe('run-2');
    const run4 = newRun('run-4');
    expect(await check(run4.runId, run4.pageId)).toMatchObject({ status: 'unchanged' });

    // Delete the approving run (row and folder): the baseline survives and still silences.
    db.db.delete(runs).where(eq(runs.id, 'run-2')).run();
    rmSync(join(dataDir, 'runs', 'run-2'), { recursive: true, force: true });
    const active = getBaseline(db, { projectId, pagePath: PAGE_PATH, viewport: VIEWPORT });
    expect(active?.id).toBe(approved.id);
    expect(active?.approvedRunId).toBeNull();
    const run5 = newRun('run-5');
    expect(await check(run5.runId, run5.pageId)).toMatchObject({ status: 'unchanged' });
  }, 90_000);

  it('approves only a PNG inside the named run folder', async () => {
    newRun('run-1');
    newRun('run-2');
    const outside = join(base, 'outside.png');
    writeFileSync(outside, await capture());
    const approve = (sourceImagePath: string, runId: string) =>
      approveBaseline(
        db,
        { projectId, pagePath: PAGE_PATH, viewport: VIEWPORT, sourceImagePath, runId },
        dataDir,
      );
    await expect(approve(outside, 'run-1')).rejects.toBeInstanceOf(BaselineImageError);

    seededChange = true;
    const run3 = newRun('run-3');
    const first = await check(run3.runId, run3.pageId);
    expect(first.status).toBe('baseline_created');
    seededChange = false;
    const run4 = newRun('run-4');
    const changed = await check(run4.runId, run4.pageId);
    if (changed.status !== 'changed') throw new Error('expected a change');
    // A file of run-4 cannot be approved as a file of another run.
    await expect(approve(changed.candidatePath, 'run-1')).rejects.toBeInstanceOf(
      BaselineImageError,
    );
    // The diff image is a PNG of the run too, but the JPEG evidence screenshots are refused.
    const jpeg = join(dataDir, 'runs', 'run-4', 'visual', 'shot.jpg');
    writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    await expect(approve(jpeg, 'run-4')).rejects.toBeInstanceOf(BaselineImageError);
    expect(
      getBaseline(db, { projectId, pagePath: PAGE_PATH, viewport: VIEWPORT })?.approvedRunId,
    ).toBe('run-3');
  }, 90_000);

  it('derives the candidate and its ownership from the persisted visual finding', async () => {
    const run1 = newRun('run-1');
    await check(run1.runId, run1.pageId);
    seededChange = true;
    const run2 = newRun('run-2');
    const changed = await check(run2.runId, run2.pageId);
    if (changed.status !== 'changed') throw new Error('expected a change');
    const [diffEvidenceId] = store.insertEvidence(run2.runId, 'page', run2.pageId, [
      { kind: 'visual_diff', pathOrJson: changed.diffImagePath },
    ]);
    if (diffEvidenceId === undefined) throw new Error('no diff evidence');
    const finding = buildVisualFinding({ ...run2, pagePath: PAGE_PATH, result: changed, diffEvidenceId });
    store.insertFinding(finding);

    const otherProjectId = store.ensureProject('/work/other-shop', 'other', 1).id;
    const input = {
      findingId: finding.id,
      projectId: otherProjectId,
      pagePath: '/other',
      viewport: { width: 100, height: 100 },
      sourceImagePath: changed.diffImagePath,
      runId: run2.runId,
    };
    const approved = await approveBaseline(db, input, dataDir);
    expect(approved).toMatchObject({ projectId, pagePath: PAGE_PATH, viewport: VIEWPORT });
    expect(readFileSync(join(dataDir, approved.imagePath))).toEqual(readFileSync(changed.candidatePath));

    const wrongPage = newRun('run-3');
    db.sqlite.prepare('update evidence set owner_id = ? where id = ?').run(wrongPage.pageId, diffEvidenceId);
    await expect(approveBaseline(db, input, dataDir)).rejects.toBeInstanceOf(BaselineImageError);
  }, 90_000);

  it('preserves the approved baseline row when the stored image is gone', async () => {
    const run1 = newRun('run-1');
    await check(run1.runId, run1.pageId);
    const key = { projectId, pagePath: PAGE_PATH, viewport: VIEWPORT };
    const original = getBaseline(db, key);
    expect(original).not.toBeNull();
    rmSync(join(dataDir, 'baselines'), { recursive: true, force: true });
    seededChange = true;
    const run2 = newRun('run-2');
    await expect(check(run2.runId, run2.pageId)).rejects.toThrow('approved baseline image is unavailable');
    expect(getBaseline(db, key)).toEqual(original);
  }, 60_000);

  it('creates only one baseline when the first captures overlap', async () => {
    const first = newRun('run-1');
    const second = newRun('run-2');
    const png = await capture();
    const key = { projectId, pagePath: PAGE_PATH, viewport: VIEWPORT };
    const results = await Promise.all([first, second].map((run) =>
      compareWithBaseline(db, dataDir, { ...run, ...key, png }),
    ));
    expect(results.map((result) => result.status).sort()).toEqual(['baseline_created', 'unchanged']);
    expect(results[0]?.baseline.id).toBe(results[1]?.baseline.id);
  }, 60_000);

  it('removes an aborted first capture without inserting its baseline', async () => {
    const run = newRun('run-1');
    const key = { projectId, pagePath: PAGE_PATH, viewport: VIEWPORT };
    const png = await capture();
    const controller = new AbortController();
    const reason = new Error('baseline write aborted');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-invoked below with the spied receiver via `.call(this, ...)`.
    const write = EvidenceWriter.prototype.write;
    const writing = vi
      .spyOn(EvidenceWriter.prototype, 'write')
      .mockImplementationOnce(async function (this: EvidenceWriter, segments, data) {
        const file = await write.call(this, segments, data);
        controller.abort(reason);
        return file;
      });
    try {
      const checked = compareWithBaseline(db, dataDir, {
        ...run,
        ...key,
        png,
        signal: controller.signal,
      });
      await expect(checked).rejects.toBe(reason);
      expect(getBaseline(db, key)).toBeNull();
      expect(readdirSync(join(dataDir, 'baselines', projectId))).toEqual([]);
    } finally {
      writing.mockRestore();
    }
  }, 60_000);

  it.each([1, 2])('removes visual evidence when aborted after write %i', async (afterWrite) => {
    const first = newRun('run-1');
    await check(first.runId, first.pageId);
    seededChange = true;
    const second = newRun('run-2');
    const key = { projectId, pagePath: PAGE_PATH, viewport: VIEWPORT };
    const png = await capture();
    const controller = new AbortController();
    const reason = new Error('evidence write aborted');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-invoked below with the spied receiver via `.call(this, ...)`.
    const write = EvidenceWriter.prototype.write;
    const written: string[] = [];
    const writing = vi
      .spyOn(EvidenceWriter.prototype, 'write')
      .mockImplementation(async function (this: EvidenceWriter, segments, data) {
        const file = await write.call(this, segments, data);
        written.push(file);
        if (written.length === afterWrite) controller.abort(reason);
        return file;
      });
    try {
      const checked = compareWithBaseline(db, dataDir, {
        ...second,
        ...key,
        png,
        signal: controller.signal,
      });
      await expect(checked).rejects.toBe(reason);
      expect(written).toHaveLength(afterWrite);
      expect(readdirSync(join(dataDir, 'runs', second.runId, 'visual'))).toEqual([]);
      expect(getBaseline(db, key)?.approvedRunId).toBe(first.runId);
    } finally {
      writing.mockRestore();
    }
  }, 60_000);
});
