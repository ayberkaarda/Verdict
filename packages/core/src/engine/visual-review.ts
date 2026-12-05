// Review of visual findings (SPEC §9.5, §10 TestDetail): the images a `visual` finding was raised
// for, and approving its capture as the page's new baseline. A request names a finding, never a
// path: the diff image is the finding's own `visual_diff` evidence, the capture sits next to it in
// the same run folder, and both are read only through the evidence-file rules (a plain file inside
// `runs/<runId>/`, no link on the way). The baseline is the one the finding was compared with.

import { and, eq } from 'drizzle-orm';
import {
  MAX_RPC_FRAME_BYTES,
  type Finding,
  type ParamsOf,
  type ResultOf,
  type VisualBaseline,
  type VisualImage,
} from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { findingMapper, visualBaselineMapper } from '../db/mappers/index.js';
import { evidence, findings, pages, runs, visualBaselines } from '../db/schema.js';
import { approveBaseline, readBaselineImage } from '../visual/baselines.js';
import { candidatePathForDiff } from '../visual/check.js';
import { isPng } from '../visual/compare.js';
import { EvidenceFiles } from './evidence-files.js';

type ApproveResult = ResultOf<'engine.visual.approve'>;
type ImagesResult = ResultOf<'engine.visual.images'>;

interface VisualContext {
  readonly finding: Finding;
  readonly projectId: string;
  readonly pagePath: string;
  /** Stored path of the diff image (the finding's `visual_diff` evidence). */
  readonly diffPath: string | null;
}

// Base64 uses four bytes for each three input bytes. Leave room for the JSON-RPC envelope.
const MAX_RPC_IMAGE_BYTES = Math.floor((MAX_RPC_FRAME_BYTES - 1024) / 4) * 3;

export class VisualReview {
  private readonly db: DatabaseService;
  private readonly dataDir: string;
  private readonly files: EvidenceFiles;
  private readonly now: () => number;

  constructor(options: { db: DatabaseService; dataDir: string; now?: () => number }) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.files = new EvidenceFiles(options.dataDir);
    this.now = options.now ?? Date.now;
  }

  /** Approves the finding's capture as the baseline of its page and viewport. */
  async approve({ findingId, runId }: ParamsOf<'engine.visual.approve'>): Promise<ApproveResult> {
    const context = this.context(findingId, runId);
    if (context === null) return { ok: false, code: 'not_found', message: 'No such finding' };
    if (context === 'not_visual') {
      return { ok: false, code: 'not_visual', message: 'The finding is not a visual change' };
    }
    try {
      const baseline = await approveBaseline(this.db, { findingId, now: this.now() }, this.dataDir);
      return { ok: true, baselineId: baseline.id };
    } catch {
      return {
        ok: false,
        code: 'unavailable',
        message: 'The captured image is missing or outside its run folder',
      };
    }
  }

  /** A single image of a visual finding in the requested run. */
  async images({ findingId, runId, kind }: ParamsOf<'engine.visual.images'>): Promise<ImagesResult> {
    const context = this.context(findingId, runId);
    if (context === null || context === 'not_visual') {
      return { found: false, image: null };
    }
    if (kind === 'baseline') {
      const baseline = this.baselineOf(context);
      const bytes = baseline === null ? null : await readBaselineImage(this.dataDir, baseline);
      return { found: true, image: image(bytes) };
    }
    const diff = context.diffPath;
    const path = kind === 'candidate' && diff !== null ? candidatePathForDiff(diff) : diff;
    return { found: true, image: path === null ? null : await this.runImage(runId, path) };
  }

  private async runImage(runId: string, stored: string): Promise<VisualImage | null> {
    const file = await this.files.locate(runId, stored);
    if (file === null || file.bytes > MAX_RPC_IMAGE_BYTES) return null;
    return image(await this.files.read(file, MAX_RPC_IMAGE_BYTES + 1));
  }

  private context(findingId: string, runId: string): VisualContext | 'not_visual' | null {
    const row = this.db.db
      .select({ finding: findings, projectId: runs.projectId })
      .from(findings)
      .innerJoin(runs, eq(runs.id, findings.runId))
      .where(and(eq(findings.id, findingId), eq(runs.id, runId)))
      .get();
    if (row === undefined || row.projectId === null) return null;
    let finding: Finding;
    try {
      finding = findingMapper.fromRow(row.finding);
    } catch {
      return null;
    }
    if (finding.source !== 'visual' || finding.target === null) return 'not_visual';
    if (finding.pageId === null || finding.resultId !== null) return null;
    const page = this.db.db
      .select({ url: pages.url })
      .from(pages)
      .where(and(eq(pages.id, finding.pageId), eq(pages.runId, runId)))
      .get();
    const url = page === undefined ? null : URL.parse(page.url);
    if (url === null || `${url.pathname}${url.search}` !== finding.target) return null;
    let diffPath: string | null = null;
    for (const id of finding.observations.flatMap((observation) => observation.evidenceIds)) {
      const diff = this.db.db
        .select({ path: evidence.pathOrJson })
        .from(evidence)
        .where(and(
          eq(evidence.id, id),
          eq(evidence.runId, runId),
          eq(evidence.ownerKind, 'page'),
          eq(evidence.ownerId, finding.pageId),
          eq(evidence.kind, 'visual_diff'),
        ))
        .get();
      if (diff === undefined) continue;
      diffPath = diff.path;
      break;
    }
    return {
      finding,
      projectId: row.projectId,
      pagePath: finding.target,
      diffPath,
    };
  }

  /** The baseline the finding was compared with (`critic.baselineId`). */
  private baselineOf({ finding, projectId, pagePath }: VisualContext): VisualBaseline | null {
    const critic = finding.critic;
    const id =
      typeof critic === 'object' &&
      critic !== null &&
      !Array.isArray(critic) &&
      typeof critic['baselineId'] === 'string'
        ? critic['baselineId']
        : null;
    if (id === null) return null;
    const row = this.db.db
      .select()
      .from(visualBaselines)
      .where(and(
        eq(visualBaselines.id, id),
        eq(visualBaselines.projectId, projectId),
        eq(visualBaselines.pagePath, pagePath),
      ))
      .get();
    return row === undefined ? null : visualBaselineMapper.fromRow(row);
  }
}

function image(bytes: Buffer | null): VisualImage | null {
  if (bytes === null || bytes.length > MAX_RPC_IMAGE_BYTES || !isPng(bytes)) return null;
  return { mimeType: 'image/png', base64: bytes.toString('base64'), bytes: bytes.length };
}
