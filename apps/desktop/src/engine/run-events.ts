/**
 * Local mirror of the engine's run API (SPEC §3.6, §4.6, §4.8) for the renderer.
 *
 * The shapes follow `@verdict/shared` (`events/` and the `engine.run.*` / `engine.workspace.*`
 * contract entries), reduced to the fields the screens read, so a shared value is assignable to
 * them (`test/run-events-compat.test.ts` checks it). Swapping these for the shared types is a
 * change to this file only. The enums already come from the shared domain model.
 */
import type {
  AdaptiveSummary,
  EndpointLocality,
  FindingCategory,
  FindingSource,
  FindingVerification,
  LlmRole,
  LogLevel,
  OpenApiApprovalRequest,
  OpenApiChecklistEntry,
  OpenApiSummary,
  PatchStatus,
  PhaseEventStatus,
  ProbeAuthorisationRequest,
  ProbeId,
  ProbeNotRunReason,
  ProbeOriginStatus,
  ProbeSummary,
  RunMode,
  RunPhase,
  ScannerSummary,
  ScoreBreakdown,
  ServiceStatus,
  Severity,
  TestPriority,
  TestResultStatus,
  VisualSummary,
} from '@verdict/shared';

export type {
  AdaptiveSummary,
  EndpointLocality,
  FindingCategory,
  FindingSource,
  FindingVerification,
  LlmRole,
  LogLevel,
  OpenApiApprovalRequest,
  OpenApiChecklistEntry,
  OpenApiSummary,
  PatchStatus,
  PhaseEventStatus,
  ProbeAuthorisationRequest,
  ProbeId,
  ProbeNotRunReason,
  ProbeOriginStatus,
  ProbeSummary,
  RunMode,
  RunPhase,
  ScannerSummary,
  ServiceStatus,
  Severity,
  TestPriority,
  TestResultStatus,
  VisualSummary,
};

/** What a run is pointed at (SPEC §4.6). */
export type RunTarget =
  | { kind: 'managed'; projectPath: string }
  | { kind: 'attach'; url: string; projectPath?: string | undefined };

/** The outcome of one test as reported in `test_finished`. */
export interface TestResultSummary {
  slug: string;
  status: TestResultStatus;
  priority: TestPriority;
  durationMs: number | null;
  failedStepIndex: number | null;
  /** One-line reason for a failed, timed-out or skipped test. */
  errorMessage: string | null;
  /** 2 when a failure was retried in a fresh context (SPEC §9.1); absent means 1. */
  attempts?: number | undefined;
  /**
   * A locator was healed (SPEC §9.2): `pending` waits for approval (a kept spec), `revision`
   * became a new revision directly (a spec created in this run).
   */
  heal?: 'pending' | 'revision' | undefined;
  /** A short note, for example "passed with heal (pending approval)". */
  note?: string | undefined;
}

/**
 * The part of a finding the run view needs: from the `finding` event (a full finding) or the
 * summary's finding list. The optional fields are absent from older producers.
 */
export interface FindingSummary {
  id: string;
  severity: Severity;
  title: string;
  /** Where it was observed, for example a page path. */
  target: string | null;
  source?: FindingSource | undefined;
  category?: FindingCategory | undefined;
  confidence?: number | undefined;
  patchStatus?: PatchStatus | undefined;
  /** The result that owns the finding; opens its failure bundle. */
  resultId?: string | null | undefined;
  /** `file:line:column` of the best mapped location, or `unknown` (summary entries only). */
  location?: string | undefined;
  /** Scanner and probe rule (`sql.string-concat`, `deps.advisory:<id>`); absent from older producers. */
  ruleId?: string | null | undefined;
  /** Scanner and probe findings: how the finding was confirmed; absent otherwise. */
  verification?: FindingVerification | null | undefined;
}

/** Sub-scores in [0, 1], `null` meaning n/a (SPEC §7), with the scorer's notes and breakdown. */
export interface HealthScore {
  overall: number | null;
  functional: number | null;
  stability: number | null;
  a11y: number | null;
  security: number | null;
  notes: string[];
  /** The scorer's breakdown (weights used, counted security findings); absent on older scores. */
  breakdown?: ScoreBreakdown | undefined;
}

export type RunOutcome = 'completed' | 'cancelled' | 'failed';

/** The profile and model one LLM role uses in a run. */
export interface LlmRoleUsage {
  role: LlmRole;
  profileId: string;
  profileLabel: string;
  model: string;
  locality: EndpointLocality;
  /** The model runs off this machine: the role shows the Cloud model badge. */
  cloud: boolean;
}

/**
 * The LLM side of a run (SPEC §3.5): `disabled` (no planner model), `ready`, or `unavailable`
 * (the provider could not be used; the run continues without it and `message` says why).
 */
export interface RunLlmInfo {
  status: 'disabled' | 'ready' | 'unavailable';
  roles: LlmRoleUsage[];
  /** True while any role uses a cloud model. */
  cloudModel: boolean;
  /** Redacted reason when the run continues without the LLM. */
  message: string | null;
  /** Model calls so far, by purpose (calibration and retries included). */
  calls?: Record<string, number> | undefined;
  /** Analysis slots left after planning and generation. */
  analysisSlots?: number | undefined;
}

/** Why a run is partial. */
export type PartialReason =
  'deadline' | 'startup' | 'cancelled' | 'crawl_failed' | 'crawl_budget' | 'run_budget';

/** The final report of a run, complete or partial (the fields RunView and History use). */
export interface RunSummary {
  runId: string;
  status: RunOutcome;
  partial: boolean;
  partialReason: PartialReason | null;
  mode: RunMode;
  /**
   * The target as it may be stored and shown: an attach URL without query, fragment or
   * credentials, with secrets redacted. History keeps this one, never the start parameters.
   */
  target: RunTarget;
  startedAt: number;
  finishedAt: number;
  pages: { url: string; status: number | null; errors: number }[];
  tests: {
    total: number;
    passed: number;
    failed: number;
    flaky: number;
    skipped: number;
    timeout: number;
  };
  score: HealthScore | null;
  /** Deterministic diagnoses, for example why the app did not start. */
  diagnosis: string[];
  error: string | null;
  /** Absent from runs without an LLM stage. */
  llm?: RunLlmInfo | undefined;
  /** Findings in the order they were reported, with their locations (absent from older producers). */
  findings?: FindingSummary[] | undefined;
  /** ADAPTING rounds; absent from Quick runs and older producers. */
  adaptive?: AdaptiveSummary | undefined;
  /** OpenAPI smoke; absent when no document was found. */
  openapi?: OpenApiSummary | undefined;
  /** Visual regression of kept pages; absent when the run had none to check. */
  visual?: VisualSummary | undefined;
  /** What SCANNING did: `not_run` with `quick_mode` for Quick; absent from older producers. */
  scanner?: ScannerSummary | undefined;
}

/** The typed event bus of a run (SPEC §3.6). `llm_token` does not occur without a model. */
export type RunEvent =
  | {
      type: 'phase';
      phase: RunPhase;
      status: PhaseEventStatus;
      elapsedMs: number;
      /** On `planning` events: the run's LLM roles, the cloud badge, and why it is skipped. */
      llm?: RunLlmInfo | undefined;
    }
  | {
      type: 'log';
      level: LogLevel;
      message: string;
      /** An OpenAPI approval request: the run waits for the answer while tests keep running. */
      openapiApproval?: OpenApiApprovalRequest | undefined;
      /**
       * A probe authorisation request for an attached or reused loopback service (SPEC §4.6):
       * withdrawn when PROBING starts without an answer.
       */
      probeAuthorisation?: ProbeAuthorisationRequest | undefined;
    }
  | {
      type: 'service_status';
      service: string;
      status: ServiceStatus;
      url?: string | undefined;
      detail?: string | undefined;
    }
  | { type: 'page_discovered'; url: string; status: number; errors: number }
  | { type: 'test_started'; testId: string; title: string }
  | { type: 'test_finished'; testId: string; result: TestResultSummary }
  | { type: 'finding'; finding: FindingSummary }
  | { type: 'score_updated'; score: HealthScore }
  | { type: 'run_finished'; summary: RunSummary; partial: boolean };

/** `engine.run.start` parameters and result. */
export interface RunStartParams {
  target: RunTarget;
  mode: RunMode;
  /**
   * Loopback origins the user authorised for active security probes in this run only (Deep;
   * SPEC §4.6). Never stored by the renderer.
   */
  probeOrigins?: string[] | undefined;
}

/**
 * Why a run start was refused; nothing was started. `node_missing`: a managed launch needs Node
 * on this computer and none was found (SPEC §1.2); attach runs are never refused for it.
 */
export type RunRefusalCode =
  'workspace_untrusted' | 'non_loopback_refused' | 'invalid_target' | 'node_missing';

export type RunStartResult =
  { ok: true; runId: string } | { ok: false; code: RunRefusalCode; message: string };

/** A package script, shown in the trust prompt when install would run it. */
export interface WorkspaceScript {
  /** Package directory relative to the root; `''` is the root package. */
  package: string;
  name: string;
  body: string;
  markers: string[];
  /** `true`: new or different since the grant. Absent when there is nothing to compare with. */
  changed?: boolean | undefined;
}

/** `engine.workspace.trustStatus` and `engine.workspace.trust` result (SPEC §4.8). */
export interface WorkspaceTrustStatus {
  /** The canonical folder path trust is stored for. */
  canonicalPath: string;
  /** `changed`: scripts or lockfile differ from the grant, so the prompt is shown again. */
  state: 'trusted' | 'untrusted' | 'changed';
  scriptsHash: string;
  lockfileHash: string | null;
  scriptsChanged: boolean;
  lockfileChanged: boolean;
  scripts: WorkspaceScript[];
  /** Resolved launch commands; null when no launch plan could be derived. */
  launchPlan: { services: { name: string; cwd: string; command: string }[] } | null;
  /** Scripts the grant covered that are gone; absent like `WorkspaceScript.changed`. */
  removedScripts?: { package: string; name: string }[] | undefined;
}

/** A run event as it arrives in an `engine.event` notification. */
export interface RunEventEnvelope {
  runId: string;
  /** The engine's per-run sequence number (from 1); absent only in the demo stream. */
  seq?: number | undefined;
  event: RunEvent;
}

const EVENT_TYPES = new Set<string>([
  'phase',
  'log',
  'service_status',
  'page_discovered',
  'test_started',
  'test_finished',
  'finding',
  'score_updated',
  'run_finished',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRunEvent(value: unknown): value is RunEvent {
  return isRecord(value) && typeof value['type'] === 'string' && EVENT_TYPES.has(value['type']);
}

/**
 * Reads a run event out of an engine notification. Accepts `{ runId, event }` and a flat
 * `{ runId, type, ... }`; anything else (other notifications, `llm_token`) yields `undefined`.
 * The engine validates events against the contract before sending them.
 */
export function parseRunNotification(
  method: string,
  params: unknown,
): RunEventEnvelope | undefined {
  if ((method !== 'engine.event' && method !== 'run.event') || !isRecord(params)) {
    return undefined;
  }
  const runId = params['runId'];
  if (typeof runId !== 'string') {
    return undefined;
  }
  const seq = params['seq'];
  const withSeq = typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 ? { seq } : {};
  const nested = params['event'];
  if (isRunEvent(nested)) {
    return { runId, ...withSeq, event: nested };
  }
  return isRunEvent(params) ? { runId, ...withSeq, event: params } : undefined;
}
