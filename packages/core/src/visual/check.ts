import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import type { Finding, VisualBaseline } from '@verdict/shared';
import { EvidenceWriter } from '../browser/evidence.js';
import type { DatabaseService } from '../db/database.js';
import { validSegment } from '../report/evidence-names.js';
import {
  createBaselineIfMissing,
  getBaseline,
  readBaselineImage,
  BaselineImageError,
  type BaselineKey,
} from './baselines.js';
import { compareImages, severityForRatio, type VisualSeverity } from './compare.js';

// One visual check of a kept page (SPEC §9.5). The first capture of a page (no approved baseline
// for its project, path and viewport) becomes the baseline. Later captures are compared with the
// active baseline: below 1 % changed pixels nothing is reported; above it the run folder gets the
// current image (`runs/<runId>/visual/<pageId>-<w>x<h>.png`, the candidate a user may approve)
// and the diff image next to it (`...-<w>x<h>.diff.png`, evidence of kind `visual_diff` owned by
// the page). The baseline is replaced only through `approveBaseline`.

export interface VisualCheckInput extends BaselineKey {
  readonly runId: string;
  /** `pages.id` of the kept page in this run; it owns the finding and the diff evidence. */
  readonly pageId: string;
  /** The PNG from `captureVisual`. */
  readonly png: Uint8Array;
  readonly now?: number;
  readonly signal?: AbortSignal;
}

export type VisualCheckResult =
  | { readonly status: 'baseline_created'; readonly baseline: VisualBaseline }
  | { readonly status: 'unchanged'; readonly baseline: VisualBaseline; readonly ratio: number }
  | {
      readonly status: 'changed';
      readonly baseline: VisualBaseline;
      readonly ratio: number;
      readonly severity: VisualSeverity;
      readonly sizeMismatch: boolean;
      /** Absolute path of the current image in the run folder. */
      readonly candidatePath: string;
      /** Absolute path of the diff image in the run folder (the `visual_diff` evidence). */
      readonly diffImagePath: string;
    };

function fileStem(input: VisualCheckInput): string {
  if (!validSegment(input.pageId) || !validSegment(input.runId)) {
    throw new BaselineImageError('page and run ids must be valid file names');
  }
  return `${input.pageId}-${String(input.viewport.width)}x${String(input.viewport.height)}`;
}

export { candidatePathForDiff } from './baselines.js';

/** Compares a capture with the page's baseline, creating the baseline on the first run. */
export async function compareWithBaseline(
  service: DatabaseService,
  dataDir: string,
  input: VisualCheckInput,
): Promise<VisualCheckResult> {
  const { signal } = input;
  signal?.throwIfAborted();
  const stem = fileStem(input);
  const key: BaselineKey = {
    projectId: input.projectId,
    pagePath: input.pagePath,
    viewport: input.viewport,
  };
  let current = getBaseline(service, key);
  if (current === null) {
    const baseline = await createBaselineIfMissing(service, dataDir, {
      ...key,
      png: input.png,
      runId: input.runId,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (baseline !== null) return { status: 'baseline_created', baseline };
    signal?.throwIfAborted();
    current = getBaseline(service, key);
  }
  const baselinePng = current === null ? null : await readBaselineImage(dataDir, current, signal);
  signal?.throwIfAborted();
  if (current === null || baselinePng === null) {
    throw new BaselineImageError(
      'The approved baseline image is unavailable and requires a replacement approval',
    );
  }
  const comparison = compareImages(baselinePng, input.png);
  signal?.throwIfAborted();
  const severity = severityForRatio(comparison.ratio);
  if (severity === null) {
    return { status: 'unchanged', baseline: current, ratio: comparison.ratio };
  }
  const writer = (await EvidenceWriter.open(dataDir)).scope('runs', input.runId, 'visual');
  const written: string[] = [];
  try {
    // Wait for an in-flight write to return its path so it can be removed on abort.
    signal?.throwIfAborted();
    const candidatePath = await writer.write([`${stem}.png`], input.png);
    written.push(candidatePath);
    signal?.throwIfAborted();
    const diffImagePath = await writer.write([`${stem}.diff.png`], comparison.diffPng);
    written.push(diffImagePath);
    signal?.throwIfAborted();
    return {
      status: 'changed',
      baseline: current,
      ratio: comparison.ratio,
      severity,
      sizeMismatch: comparison.sizeMismatch,
      candidatePath,
      diffImagePath,
    };
  } catch (error) {
    await Promise.all(written.map((path) => unlink(path).catch(() => undefined)));
    signal?.throwIfAborted();
    throw error;
  }
}

export interface VisualFindingInput {
  readonly runId: string;
  readonly pageId: string;
  readonly pagePath: string;
  readonly result: Extract<VisualCheckResult, { status: 'changed' }>;
  /** Id of the `visual_diff` evidence row (owner kind `page`, owner `pageId`). */
  readonly diffEvidenceId: string;
}

function percent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)} %`;
}

/** The `visual` finding for a changed page, owned by the page (SPEC §6, §9.5). */
export function buildVisualFinding(input: VisualFindingInput): Finding {
  const { result } = input;
  const viewport = `${String(result.baseline.viewport.width)}x${String(result.baseline.viewport.height)}`;
  const observation = result.sizeMismatch
    ? `The page renders at a different size than its approved baseline at ${viewport}; counted as 100 % changed.`
    : `${percent(result.ratio)} of the pixels differ from the approved baseline at ${viewport}.`;
  return {
    id: randomUUID(),
    runId: input.runId,
    resultId: null,
    pageId: input.pageId,
    source: 'visual',
    severity: result.severity,
    confidence: 1,
    category: 'visual',
    title: `Visual change on ${input.pagePath} (${percent(result.ratio)} of pixels)`.slice(0, 200),
    observations: [{ text: observation.slice(0, 300), evidenceIds: [input.diffEvidenceId] }],
    hypothesis:
      'A style, layout or content change altered how the page renders since the baseline was approved.',
    recommendation:
      'Review the diff image. If the change is intended, approve the new image as the baseline; otherwise revert the change.',
    reproductionSteps: [
      `Open ${input.pagePath} at a ${viewport} viewport.`,
      'Compare it with the approved baseline image.',
    ],
    patchDiff: null,
    patchStatus: 'none',
    files: [],
    critic: {
      analysis: 'visual',
      baselineId: result.baseline.id,
      ratio: result.ratio,
      sizeMismatch: result.sizeMismatch,
    },
    groupKey: `visual:${input.pagePath}:${viewport}`,
    ruleId: 'visual-regression',
    target: input.pagePath,
  };
}
