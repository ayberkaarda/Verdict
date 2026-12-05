import { randomUUID } from 'node:crypto';
import { lstat, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Viewport, VisualBaseline } from '@verdict/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { EvidenceWriter } from '../browser/evidence.js';
import type { DatabaseService } from '../db/database.js';
import { findingMapper, visualBaselineMapper } from '../db/mappers/finding.js';
import { evidence, findings, pages, runs, visualBaselines } from '../db/schema.js';
import { EvidenceFiles } from '../engine/evidence-files.js';
import { realpathNative } from '../policy/path-policy.js';
import { validSegment } from '../report/evidence-names.js';
import { isPng } from './compare.js';

// Approved visual baselines (SPEC §6, §9.5). A baseline image lives in
// `<dataDir>/baselines/<projectId>/<baselineId>.png`, outside every run folder, so deleting the
// run that produced or approved it leaves the baseline in place (`approved_run_id` becomes NULL).
// Rows are append-only: approving a new image adds a row, and the newest row for a project, page
// path and viewport is the active baseline. `image_path` is stored relative to the data
// directory (`baselines/<projectId>/<id>.png`) and is read back only as a plain file at that place
// below the canonical data directory, reached through real directories.

/** Largest image accepted as a baseline (a 4K full-colour PNG stays well below this). */
export const MAX_BASELINE_BYTES = 32 * 1024 * 1024;

export interface BaselineKey {
  readonly projectId: string;
  /** The page's path within the app (for example `/cart`). */
  readonly pagePath: string;
  readonly viewport: Viewport;
}

export type ApproveBaselineInput =
  | { readonly findingId: string; readonly now?: number }
  | (BaselineKey & {
      /** Legacy selector, matched against a persisted finding's candidate. */
      readonly sourceImagePath: string;
      readonly runId: string;
      readonly now?: number;
    });

/** A baseline image that cannot be accepted. */
export class BaselineImageError extends Error {
  override readonly name = 'BaselineImageError';
}

function sameViewport(a: Viewport, b: Viewport): boolean {
  return a.width === b.width && a.height === b.height;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The active (newest) baseline for a project, page path and viewport, or `null`. */
export function getBaseline(service: DatabaseService, key: BaselineKey): VisualBaseline | null {
  const rows = service.db
    .select()
    .from(visualBaselines)
    .where(
      and(eq(visualBaselines.projectId, key.projectId), eq(visualBaselines.pagePath, key.pagePath)),
    )
    .orderBy(desc(visualBaselines.createdAt), sql`rowid desc`)
    .all();
  for (const row of rows) {
    const baseline = visualBaselineMapper.fromRow(row);
    if (sameViewport(baseline.viewport, key.viewport)) return baseline;
  }
  return null;
}

/**
 * The PNG bytes of a baseline, or `null` when its file is missing, not a plain file in the
 * project's baseline folder, reached through a link, or not a PNG.
 */
export async function readBaselineImage(
  dataDir: string,
  baseline: VisualBaseline,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  signal?.throwIfAborted();
  const segments = baseline.imagePath.split(/[\\/]/);
  if (
    segments.length !== 3 ||
    segments[0] !== 'baselines' ||
    segments[1] !== baseline.projectId ||
    !segments.every(validSegment)
  ) {
    return null;
  }
  try {
    const root = (await EvidenceWriter.open(dataDir)).root;
    let dir = root;
    for (const segment of segments.slice(0, -1)) {
      signal?.throwIfAborted();
      dir = join(dir, segment);
      const info = await lstat(dir);
      signal?.throwIfAborted();
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
    }
    const path = join(root, ...segments);
    const info = await lstat(path);
    signal?.throwIfAborted();
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_BASELINE_BYTES) return null;
    const canonical = await realpathNative(path);
    signal?.throwIfAborted();
    if (!samePath(canonical, path)) return null;
    const data = await readFile(path, { signal });
    signal?.throwIfAborted();
    return isPng(data) ? data : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/**
 * Copies `png` into the project's baseline folder and records it as the active baseline for the
 * key. `runId` is the run that approved it (it may later be deleted).
 */
export async function storeBaseline(
  service: DatabaseService,
  dataDir: string,
  input: BaselineImageInput,
): Promise<VisualBaseline> {
  const stored = await writeBaseline(dataDir, input, (baseline) => {
    service.db.insert(visualBaselines).values(visualBaselineMapper.toRow(baseline)).run();
    return true;
  });
  return stored.baseline;
}

type BaselineImageInput = BaselineKey & {
  readonly png: Uint8Array;
  readonly runId: string;
  readonly now?: number;
  readonly signal?: AbortSignal;
};

/** Creates a first baseline once per key, including across concurrent runs. */
export async function createBaselineIfMissing(
  service: DatabaseService,
  dataDir: string,
  input: BaselineImageInput,
): Promise<VisualBaseline | null> {
  const stored = await writeBaseline(dataDir, input, (baseline) =>
    service.db.transaction(
      (tx) => {
        if (getBaseline(service, input) !== null) return false;
        input.signal?.throwIfAborted();
        tx.insert(visualBaselines).values(visualBaselineMapper.toRow(baseline)).run();
        return true;
      },
      { behavior: 'immediate' },
    ),
  );
  return stored.inserted ? stored.baseline : null;
}

async function writeBaseline(
  dataDir: string,
  input: BaselineImageInput,
  insert: (baseline: VisualBaseline) => boolean,
): Promise<{ baseline: VisualBaseline; inserted: boolean }> {
  const { signal } = input;
  signal?.throwIfAborted();
  if (!validSegment(input.projectId)) {
    throw new BaselineImageError('the project id is not a valid folder name');
  }
  if (!isPng(input.png)) throw new BaselineImageError('a baseline must be a PNG image');
  if (input.png.byteLength > MAX_BASELINE_BYTES) {
    throw new BaselineImageError('the baseline image is too large');
  }
  const id = randomUUID();
  const fileName = `${id}.png`;
  const writer = (await EvidenceWriter.open(dataDir)).scope('baselines', input.projectId);
  signal?.throwIfAborted();
  const file = await writer.write([fileName], input.png);
  let inserted = false;
  try {
    const baseline: VisualBaseline = {
      id,
      projectId: input.projectId,
      pagePath: input.pagePath,
      viewport: { width: input.viewport.width, height: input.viewport.height },
      imagePath: `baselines/${input.projectId}/${fileName}`,
      approvedRunId: input.runId,
      createdAt: input.now ?? Date.now(),
    };
    signal?.throwIfAborted();
    inserted = insert(baseline);
    return { baseline, inserted };
  } finally {
    if (!inserted) await unlink(file).catch(() => undefined);
  }
}

/** The candidate image written next to a visual diff. */
export function candidatePathForDiff(diffImagePath: string): string | null {
  return diffImagePath.endsWith('.diff.png')
    ? `${diffImagePath.slice(0, -'.diff.png'.length)}.png`
    : null;
}

/** User approval of the candidate owned by a persisted visual finding (SPEC §9.5). */
export async function approveBaseline(
  service: DatabaseService,
  input: ApproveBaselineInput,
  dataDir: string,
): Promise<VisualBaseline> {
  const files = new EvidenceFiles(dataDir);
  const selected =
    'findingId' in input
      ? eq(findings.id, input.findingId)
      : and(eq(findings.runId, input.runId), eq(findings.target, input.pagePath));
  const rows = service.db
    .select({ finding: findings, projectId: runs.projectId, pageId: pages.id, url: pages.url })
    .from(findings)
    .innerJoin(runs, eq(runs.id, findings.runId))
    .innerJoin(pages, and(eq(pages.id, findings.pageId), eq(pages.runId, runs.id)))
    .where(and(eq(findings.source, 'visual'), selected))
    .all();
  for (const row of rows) {
    if (row.projectId === null || row.finding.resultId !== null) continue;
    const page = URL.parse(row.url);
    if (page === null) continue;
    const pagePath = `${page.pathname}${page.search}`;
    const finding = findingMapper.fromRow(row.finding);
    if (finding.target !== pagePath) continue;
    const critic = finding.critic;
    if (typeof critic !== 'object' || critic === null || Array.isArray(critic)) continue;
    const baselineId = critic['baselineId'];
    if (typeof baselineId !== 'string') continue;
    const baselineRow = service.db
      .select()
      .from(visualBaselines)
      .where(
        and(
          eq(visualBaselines.id, baselineId),
          eq(visualBaselines.projectId, row.projectId),
          eq(visualBaselines.pagePath, pagePath),
        ),
      )
      .get();
    if (baselineRow === undefined) continue;
    const { viewport } = visualBaselineMapper.fromRow(baselineRow);
    if (
      !('findingId' in input) &&
      (input.projectId !== row.projectId || !sameViewport(input.viewport, viewport))
    ) continue;
    const expected = `visual/${row.pageId}-${String(viewport.width)}x${String(viewport.height)}.diff.png`;
    for (const id of finding.observations.flatMap((observation) => observation.evidenceIds)) {
      const diff = service.db
        .select({ path: evidence.pathOrJson })
        .from(evidence)
        .where(
          and(
            eq(evidence.id, id),
            eq(evidence.runId, finding.runId),
            eq(evidence.ownerKind, 'page'),
            eq(evidence.ownerId, row.pageId),
            eq(evidence.kind, 'visual_diff'),
          ),
        )
        .get();
      if (diff === undefined) continue;
      const stored = await files.locate(finding.runId, diff.path);
      if (stored?.name !== expected) continue;
      const candidate = candidatePathForDiff(stored.path);
      if (
        candidate === null ||
        (!('findingId' in input) && !samePath(input.sourceImagePath, candidate))
      ) continue;
      const located = await files.locate(finding.runId, candidate);
      if (located === null || located.bytes > MAX_BASELINE_BYTES) continue;
      const png = await files.read(located, MAX_BASELINE_BYTES);
      if (png === null) continue;
      return storeBaseline(service, dataDir, {
        projectId: row.projectId,
        pagePath,
        viewport,
        runId: finding.runId,
        png,
        ...(input.now === undefined ? {} : { now: input.now }),
      });
    }
  }
  throw new BaselineImageError('the visual finding has no eligible candidate image');
}
