/**
 * The engine's history API types (SPEC §6, §8.6, §9.1, §9.2) as the renderer uses them: the
 * results of `engine.runs.list|get|diff|export`, `engine.findings.list`, `engine.bundle.get`,
 * `engine.evidence.read` and `engine.heals.list|approve|reject`, from `@verdict/shared`.
 *
 * A few types add optional "renderer extras" the contract does not carry. The screens use them
 * when present (the preview fixture sends them) and work without them, so every shared value is
 * assignable to these types.
 */
import type * as Shared from '@verdict/shared';

export type {
  ActionHistoryEntryInfo,
  BundleFinding,
  BundleLocation,
  BundleLocations,
  BundleStep,
  CriticFileResult,
  CriticSummary,
  EvidenceIndexEntry,
  EvidenceKind,
  EvidenceReadResult,
  FindingCategory,
  FindingCounts,
  FindingInfo,
  FindingSource,
  HealDecisionResult,
  HealStepInfo,
  HistoryDiff,
  HistoryDiffEntry,
  OpenApiApprovalInfo,
  PatchStatus,
  PendingHealInfo,
  RunDiffResult,
  RunExport,
  RunMode,
  RunScore,
  RunSpecOutcome,
  RunTargetInfo,
  RunTestCounts,
  Severity,
  SpecStatus,
  TestPriority,
  TestResultStatus,
  VisualImage,
} from '@verdict/shared';

/** Which image of a visual finding to read (SPEC §9.5). */
export type VisualImageKind = Shared.ParamsOf<'engine.visual.images'>['kind'];

/** One image of a visual finding; `image` is `null` when it is missing, unreadable or too big. */
export type VisualImageResult = Shared.ResultOf<'engine.visual.images'>;

/** `engine.visual.approve`: the finding's capture became the page's baseline, or why not. */
export type VisualApproveResult = Shared.ResultOf<'engine.visual.approve'>;

/** One row of `engine.runs.list`. */
export type RunListItem = Shared.RunListItem & {
  /** Renderer extra: why a partial or failed run stopped, in a few words. */
  endReason?: string | undefined;
};

/** One test result of a run, with the spec revision it executed. */
export type RunResultInfo = Shared.RunResultInfo & {
  /** Renderer extra: the test's priority. */
  priority?: Shared.TestPriority | undefined;
};

/** `engine.runs.get`: one run with its pages, results and finding counts. */
export type RunDetail = Omit<Shared.RunDetail, 'summary' | 'results'> & {
  summary: RunListItem;
  results: RunResultInfo[];
};

/** A rectangle tied to the failure, in screenshot pixels. */
export interface ScreenshotOutline {
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
}

/** `engine.bundle.get`: the failure bundle of one result (SPEC §8.6). */
export type FailureBundle = Shared.FailureBundle & {
  /** Renderer extra: elements tied to the failure, outlined on the screenshot. */
  screenshotOutlines?: ScreenshotOutline[] | undefined;
  /** Renderer extra: size and page of the screenshot, for its caption. */
  screenshotInfo?: { width: number; height: number; urlPath: string } | undefined;
};

/** `engine.runs.list` result. */
export interface RunListPage {
  runs: RunListItem[];
  nextCursor: string | null;
}
