export { CancelledError } from './abort.js';
export { type AxeSummary } from './axe.js';
export {
  crawl,
  crawlKey,
  type CrawledPage,
  type CrawlOptions,
  type CrawlResult,
} from './crawler.js';
export { FILL_REDACTION_MARKER } from './fill-secrets.js';
export {
  ElementFingerprintSchema,
  identifierKey,
  isExactIdentifier,
  parseFingerprint,
  sameIdentifier,
  type ElementFingerprint,
  type StepFingerprint,
} from './fingerprint.js';
export {
  BlockedRedirectError,
  followPageRedirects,
  navigate,
  type RedirectFollower,
} from './navigate.js';
export {
  EvidencePathError,
  EvidenceWriter,
  SCREENSHOT_MASK_COLOR,
  SCREENSHOT_MASK_SELECTOR,
} from './evidence.js';
export {
  type ConsoleRecord,
  type HttpErrorRecord,
  type PageErrorRecord,
  type TransportFailureRecord,
} from './observer.js';
export {
  BrowserPoolClosedError,
  createBrowserPool,
  defaultWorkerCount,
  type BrowserPool,
  type BrowserPoolOptions,
  type WithContextOptions,
} from './pool.js';
export {
  runSpecWithRetry,
  type RetriedSpecResult,
  type RetriedSpecStatus,
  type RetryHooks,
  type RunnerFindingDraft,
} from './retry.js';
export {
  HEAL_SIMILARITY,
  healedSpec,
  MAX_HEAL_CANDIDATES,
  type HealCandidate,
  type HealRecord,
  type LocatorUpdateNote,
  type LocatorUpdateReason,
} from './self-heal.js';
export { buildSmokeSpecs, SMOKE_OBSERVATION_WINDOW_MS, smokeSlug } from './smoke-specs.js';
export {
  runSpec,
  type ActionHistoryEntry,
  type RunSpecOptions,
  type SpecEvidence,
  type SpecResult,
  type SpecResultStatus,
  type SpecSkipReason,
} from './spec-runner.js';
export { type Vitals } from './vitals.js';
