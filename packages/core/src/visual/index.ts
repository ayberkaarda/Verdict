export {
  approveBaseline,
  BaselineImageError,
  getBaseline,
  MAX_BASELINE_BYTES,
  readBaselineImage,
  storeBaseline,
  type ApproveBaselineInput,
  type BaselineKey,
} from './baselines.js';
export { captureVisual, DEFAULT_VISUAL_VIEWPORT, type VisualCaptureOptions } from './capture.js';
export {
  buildVisualFinding,
  candidatePathForDiff,
  compareWithBaseline,
  type VisualCheckInput,
  type VisualCheckResult,
  type VisualFindingInput,
} from './check.js';
export {
  compareImages,
  isPng,
  LOW_RATIO,
  MEDIUM_RATIO,
  PIXEL_THRESHOLD,
  severityForRatio,
  type ImageComparison,
  type VisualSeverity,
} from './compare.js';
