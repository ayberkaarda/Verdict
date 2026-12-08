import { z } from 'zod';
import {
  BrowserDownloadPhaseSchema,
  EndpointLocalitySchema,
  LlmRoleSchema,
  OpenApiApprovalRequestSchema,
  ProbeAuthorisationRequestSchema,
  RunTargetSchema,
  ScannerSummarySchema,
  ScoreBreakdownSchema,
  securityKeys,
  type ContractRunModeSchema,
} from '../contract/methods.js';
import { FindingSchema, IdSchema, TimestampSchema } from '../domain/entities.js';
import {
  AiRunPurposeSchema,
  AxeStatusSchema,
  FindingCategorySchema,
  FindingSourceSchema,
  FindingVerificationSchema,
  LogLevelSchema,
  PatchStatusSchema,
  PhaseEventStatusSchema,
  RunModeSchema,
  RunPhaseSchema,
  ServiceStatusSchema,
  SeveritySchema,
  TestPrioritySchema,
  TestResultStatusSchema,
} from '../domain/enums.js';

// The typed RunEvent bus (SPEC §3.6), the run options a front end passes to the orchestrator
// (SPEC §4.6) and the shapes of the final summary and speed metrics (SPEC §3.7).

// The contract keeps its own copy of the run modes (it may import only zod); both must agree.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type RunModesAgree = Assert<
  Same<z.infer<typeof ContractRunModeSchema>, z.infer<typeof RunModeSchema>>
>;

const Count = z.int().nonnegative();
const Millis = z.number().nonnegative();

/** Options of one run. Front ends decide how `trustWorkspace` and `allowNonLoopback` are granted. */
export const RunOptionsSchema = z.strictObject({
  target: RunTargetSchema,
  mode: RunModeSchema.default('quick'),
  /** Grants (and records) workspace trust for a managed run, like the CLI's `--trust-workspace`. */
  trustWorkspace: z.boolean().optional(),
  /** The explicit setting that permits a non-loopback attach URL; confirmation is still asked. */
  allowNonLoopback: z.boolean().optional(),
  /**
   * Loopback origins authorised for active security probes in this run only (Deep; SPEC §4.6).
   * The orchestrator normalises them and refuses the run (`invalid_target`) for a non-loopback
   * or malformed origin. Never stored.
   */
  probeOrigins: z.array(z.string().min(1).max(2048)).max(8).optional(),
  /**
   * Loopback origins the user declined probes for in this run (SPEC §4.6): recorded `declined`
   * without asking; declining wins over `probeOrigins`. Same checks as `probeOrigins`.
   */
  probeDeclined: z.array(z.string().min(1).max(2048)).max(8).optional(),
  /**
   * When present, the only origins probes may reach in this run, managed ones included (a front
   * end whose grants come from its launch configuration, such as MCP's `--allow-probes`). Empty:
   * nothing is probed. Same checks as `probeOrigins`.
   */
  probeOnly: z.array(z.string().min(1).max(2048)).max(8).optional(),
});
export type RunOptions = z.infer<typeof RunOptionsSchema>;
export type RunOptionsInput = z.input<typeof RunOptionsSchema>;

const Score = z.number().min(0).max(1).nullable();

/** Health score (SPEC §7); the shape `computeHealthScore` returns. `null` means n/a. */
export const HealthScoreSchema = z.object({
  overall: Score,
  functional: Score,
  stability: Score,
  a11y: Score,
  security: Score,
  notes: z.array(z.string()),
  /** How the scorer arrived at its numbers; absent on scores stored before it was reported. */
  breakdown: ScoreBreakdownSchema.optional(),
});
export type HealthScore = z.infer<typeof HealthScoreSchema>;

/** The outcome of one test as reported in `test_finished`. */
export const TestResultSummarySchema = z.object({
  slug: z.string(),
  status: TestResultStatusSchema,
  priority: TestPrioritySchema,
  durationMs: Millis.nullable(),
  failedStepIndex: Count.nullable(),
  errorMessage: z.string().nullable(),
  /** 2 when a failure was retried in a fresh context (SPEC §9.1); absent means 1. */
  attempts: z.int().min(1).max(2).optional(),
  /**
   * A locator was healed (SPEC §9.2): `pending` waits for approval (kept spec), `revision` became
   * a new revision directly (a generated spec created in this run).
   */
  heal: z.enum(['pending', 'revision']).optional(),
  /** A short note for the user: "passed with heal (pending approval)", "locator update needed". */
  note: z.string().optional(),
});
export type TestResultSummary = z.infer<typeof TestResultSummarySchema>;

/** Speed metrics stored in `runs.metrics_json` at the end of each run (SPEC §3.7). */
export const RunMetricsSchema = z.object({
  totalMs: Millis,
  phaseMs: z.partialRecord(RunPhaseSchema, Millis),
  /** Time from run start to the first diagnostic event (SPEC §3.1); null if none was emitted. */
  firstDiagnosticMs: Millis.nullable(),
  llmCalls: z.record(z.string(), Count),
  llmLatencyMs: Millis,
  tokensPerSec: z.number().nonnegative().nullable(),
  calibratedEstimate: Count.nullable(),
  generatedSpecs: Count,
  acceptedSpecs: Count,
  executedSpecs: Count,
  workers: Count,
  cacheHits: Count,
  cacheMisses: Count,
});
export type RunMetrics = z.infer<typeof RunMetricsSchema>;

export const ServiceSummarySchema = z.object({
  name: z.string(),
  status: ServiceStatusSchema,
  url: z.string().nullable(),
  detail: z.string().nullable(),
  /** Last redacted stderr lines; the evidence for a failed service. */
  stderrTail: z.array(z.string()),
});
export type ServiceSummary = z.infer<typeof ServiceSummarySchema>;

export const PageSummarySchema = z.object({
  url: z.string(),
  status: z.int().min(0).max(999).nullable(),
  errors: Count,
});
export type PageSummary = z.infer<typeof PageSummarySchema>;

/** axe result of one crawled page as carried by `page_discovered`: violated rules per impact. */
export const PageAxeCountsSchema = z.object({
  status: AxeStatusSchema,
  minor: Count,
  moderate: Count,
  serious: Count,
  critical: Count,
});
export type PageAxeCounts = z.infer<typeof PageAxeCountsSchema>;

/**
 * Why a run is partial: the global deadline, a startup that failed or consumed its sub-budget, a
 * cancel, a crawl that failed or stopped at its sub-budget, or smoke tests skipped at the run
 * budget.
 */
export const PartialReasonValues = [
  'deadline',
  'startup',
  'cancelled',
  'crawl_failed',
  'crawl_budget',
  'run_budget',
] as const;
export const PartialReasonSchema = z.enum(PartialReasonValues);
export type PartialReason = z.infer<typeof PartialReasonSchema>;

export const RunOutcomeValues = ['completed', 'cancelled', 'failed'] as const;
export const RunOutcomeSchema = z.enum(RunOutcomeValues);
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;

/** The profile and model one LLM role uses in a run (SPEC §3.5, §4.8). */
export const LlmRoleUsageSchema = z.object({
  role: LlmRoleSchema,
  profileId: z.string(),
  profileLabel: z.string(),
  model: z.string(),
  locality: EndpointLocalitySchema,
  /** The model runs off this machine: the role shows the "Cloud model" badge. */
  cloud: z.boolean(),
});
export type LlmRoleUsage = z.infer<typeof LlmRoleUsageSchema>;

/**
 * Whether a run uses the LLM: `disabled` (no planner model configured or LLM turned off),
 * `ready`, or `unavailable` (the provider could not be used; the run continues LLM-free and
 * `message` says why).
 */
export const LlmRunStatusValues = ['disabled', 'ready', 'unavailable'] as const;
export const LlmRunStatusSchema = z.enum(LlmRunStatusValues);
export type LlmRunStatus = z.infer<typeof LlmRunStatusSchema>;

/** The LLM side of a run: roles, the cloud badge and, when it was not used, why. */
export const RunLlmInfoSchema = z.object({
  status: LlmRunStatusSchema,
  roles: z.array(LlmRoleUsageSchema),
  /** True while any role uses a cloud model; front ends show the "Cloud model" badge. */
  cloudModel: z.boolean(),
  /** A clear, redacted reason when the run continues without the LLM. */
  message: z.string().nullable(),
  /** `LlmCallBudget` debits so far, by purpose (calibration and retries included). */
  calls: z.record(z.string(), Count).optional(),
  /** Analysis slots left after planning and generation (SPEC §3.2). */
  analysisSlots: Count.optional(),
});
export type RunLlmInfo = z.infer<typeof RunLlmInfoSchema>;

/** One finding as listed in the run summary (the full finding comes with its `finding` event). */
export const FindingSummarySchema = z
  .object({
    id: IdSchema,
    source: FindingSourceSchema,
    severity: SeveritySchema,
    category: FindingCategorySchema,
    confidence: z.number().min(0).max(1),
    title: z.string(),
    /** `file:line:column` of the best mapped source location, or `unknown` (SPEC §8.3). */
    location: z.string(),
    patchStatus: PatchStatusSchema,
    resultId: IdSchema.nullable(),
    target: z.string().nullable(),
    /**
     * Scanner and probe rule (`secrets.private-key`, `deps.advisory:<id>`). Required and nonblank
     * (with `target`) for security findings; may be absent from older producers otherwise.
     */
    ruleId: z.string().nullable().optional(),
    /** Scanner and probe findings: how the finding was confirmed; absent otherwise. */
    verification: FindingVerificationSchema.nullable().optional(),
  })
  // Security scanner/probe summaries need their score keys; legacy a11y summaries do not.
  .superRefine(securityKeys);
export type FindingSummary = z.infer<typeof FindingSummarySchema>;

/** Regression memory and reliability counts of a run (SPEC §3.4, §9.1, §9.2). */
export const RegressionSummarySchema = z.object({
  /** Kept specs scheduled first in this run. */
  kept: Count,
  /** Results that passed with a heal waiting for approval. */
  healsPending: Count,
  /** Heals that became a new revision directly (generated specs created in this run). */
  healsApplied: Count,
  /** Results that failed with "locator update needed". */
  locatorUpdates: Count,
  /** Specs retired in this run (vanished route or consecutive failures). */
  retired: Count,
  flaky: Count,
});
export type RegressionSummary = z.infer<typeof RegressionSummarySchema>;

/**
 * Why ADAPTING stopped (SPEC §3.1, §4.7): every allowed round ran (`round_cap`), no planner model
 * can be used (`no_llm`), the call counter is spent (`llm_calls`), the one test cap is reached
 * (`test_cap`), too little run time is left (`time`), the analysis left nothing to follow up
 * (`no_targets`), or a round added no new spec (`nothing_new`).
 */
export const AdaptiveStopReasonValues = [
  'round_cap',
  'no_llm',
  'llm_calls',
  'test_cap',
  'time',
  'no_targets',
  'nothing_new',
] as const;
export const AdaptiveStopReasonSchema = z.enum(AdaptiveStopReasonValues);
export type AdaptiveStopReason = z.infer<typeof AdaptiveStopReasonSchema>;

/** The ADAPTING rounds of a Standard or Deep run (SPEC §3.1, §4.7). */
export const AdaptiveSummarySchema = z.object({
  /** Rounds that sent a request for new specs. */
  rounds: Count,
  /** Specs requested over all rounds (at most N per round). */
  requested: Count,
  /** Adaptive specs admitted and queued. */
  accepted: Count,
  /** Specs refused as duplicates of a spec of this run or of the project. */
  duplicates: Count,
  /** Specs refused as irrelevant: a page outside the discovered routes or the run's origins. */
  irrelevant: Count,
  /** Null while the run stopped before ADAPTING decided (deadline, cancel). */
  stopReason: AdaptiveStopReasonSchema.nullable(),
});
export type AdaptiveSummary = z.infer<typeof AdaptiveSummarySchema>;

/**
 * How a service origin's OpenAPI operations were decided (SPEC §9.4): every eligible GET for a
 * service this run launched from a trusted workspace (`managed`), the stored approval
 * (`stored`), an answer given during the run (`answered`), or no answer, so none ran
 * (`not_answered`; the next run asks again).
 */
export const OpenApiApprovalStatusValues = [
  'managed',
  'stored',
  'answered',
  'not_answered',
] as const;
export const OpenApiApprovalStatusSchema = z.enum(OpenApiApprovalStatusValues);
export type OpenApiApprovalStatus = z.infer<typeof OpenApiApprovalStatusSchema>;

/** OpenAPI smoke of a run (SPEC §9.4). */
export const OpenApiSummarySchema = z.object({
  /** Documents found and parsed (one per service origin). */
  documents: Count,
  /** `api_get` specs admitted this run, new and kept. */
  specs: Count,
  approvals: z.array(z.object({ origin: z.string(), status: OpenApiApprovalStatusSchema })),
});
export type OpenApiSummary = z.infer<typeof OpenApiSummarySchema>;

/** Visual regression of a run's kept pages (SPEC §9.5). */
export const VisualSummarySchema = z.object({
  /** Kept pages captured and compared. */
  checked: Count,
  baselinesCreated: Count,
  changed: Count,
  /** Kept pages that could not be captured (outside the origins, capture failed, budget). */
  notCaptured: Count,
});
export type VisualSummary = z.infer<typeof VisualSummarySchema>;

/** The final report of a run, complete or partial. */
export const RunSummarySchema = z.object({
  runId: IdSchema,
  status: RunOutcomeSchema,
  partial: z.boolean(),
  partialReason: PartialReasonSchema.nullable(),
  mode: RunModeSchema,
  target: RunTargetSchema,
  origins: z.array(z.string()),
  /** The last phase the run entered before it finished. */
  lastPhase: RunPhaseSchema,
  startedAt: TimestampSchema,
  finishedAt: TimestampSchema,
  services: z.array(ServiceSummarySchema),
  pages: z.array(PageSummarySchema),
  tests: z.object({
    total: Count,
    passed: Count,
    failed: Count,
    flaky: Count,
    skipped: Count,
    timeout: Count,
  }),
  score: HealthScoreSchema.nullable(),
  /** Deterministic diagnoses (for example why the app did not start). */
  diagnosis: z.array(z.string()),
  error: z.string().nullable(),
  metrics: RunMetricsSchema,
  /** The LLM roles of the run and whether they were used (absent from LLM-free producers). */
  llm: RunLlmInfoSchema.optional(),
  /** Findings of the run in the order they were reported (absent from older producers). */
  findings: z.array(FindingSummarySchema).optional(),
  /** Kept, heal and flaky counts (absent from older producers). */
  regression: RegressionSummarySchema.optional(),
  /** ADAPTING rounds; absent from Quick runs (no adaptive rounds) and older producers. */
  adaptive: AdaptiveSummarySchema.optional(),
  /** OpenAPI smoke; absent when no document was found. */
  openapi: OpenApiSummarySchema.optional(),
  /** Visual regression; absent when the run had no kept page to check. */
  visual: VisualSummarySchema.optional(),
  /** SCANNING (SPEC §4.7): `not_run` with `quick_mode` for Quick; absent from older producers. */
  scanner: ScannerSummarySchema.optional(),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

/** The RunEvent union (SPEC §3.6). Every event is redacted before persistence and fan-out. */
export const RunEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('phase'),
    phase: RunPhaseSchema,
    status: PhaseEventStatusSchema,
    elapsedMs: Millis,
    /**
     * On `planning` events (and the `generating` event that ends with the provider unusable): the
     * run's LLM roles, the cloud badge, and why the LLM is not used.
     */
    llm: RunLlmInfoSchema.optional(),
  }),
  z.object({
    type: z.literal('log'),
    level: LogLevelSchema,
    message: z.string(),
    /**
     * An OpenAPI approval request (SPEC §9.4): the run waits for
     * `engine.run.openapiApproval.answer` while its other tests keep running.
     */
    openapiApproval: OpenApiApprovalRequestSchema.optional(),
    /**
     * A probe authorisation request (SPEC §4.6): the run waits for
     * `engine.run.probeAuthorisation.answer` while its tests keep running; without an answer by
     * the time PROBING starts the request is withdrawn and the origin is not probed.
     */
    probeAuthorisation: ProbeAuthorisationRequestSchema.optional(),
  }),
  z.object({
    type: z.literal('service_status'),
    service: z.string(),
    status: ServiceStatusSchema,
    url: z.string().optional(),
    detail: z.string().optional(),
  }),
  z.object({
    type: z.literal('page_discovered'),
    url: z.string(),
    status: z.int().min(0).max(999),
    errors: Count,
    /** The page's axe scan: violated rules per impact (absent from producers that predate it). */
    axe: PageAxeCountsSchema.optional(),
  }),
  z.object({ type: z.literal('test_started'), testId: z.string(), title: z.string() }),
  z.object({
    type: z.literal('test_finished'),
    testId: z.string(),
    result: TestResultSummarySchema,
  }),
  z.object({ type: z.literal('finding'), finding: FindingSchema }),
  z.object({ type: z.literal('score_updated'), score: HealthScoreSchema }),
  z.object({
    type: z.literal('llm_token'),
    callId: z.string(),
    token: z.string(),
    /** Which call the text belongs to (`plan` or `generate`). */
    purpose: AiRunPurposeSchema.optional(),
  }),
  z.object({ type: z.literal('run_finished'), summary: RunSummarySchema, partial: z.boolean() }),
]);
export type RunEvent = z.infer<typeof RunEventSchema>;

/** Diagnostic events count toward the 30 s first-result target (SPEC §3.1). */
export function isDiagnosticEvent(event: RunEvent): boolean {
  return (
    event.type === 'service_status' ||
    event.type === 'page_discovered' ||
    event.type === 'test_finished'
  );
}

/** JSON-RPC notification method that carries run events from the engine to its front end. */
export const ENGINE_EVENT_METHOD = 'engine.event';

export const EngineEventParamsSchema = z.object({
  runId: IdSchema,
  /** Per-run sequence number, starting at 1. */
  seq: z.int().positive(),
  event: RunEventSchema,
});
export type EngineEventParams = z.infer<typeof EngineEventParamsSchema>;

/**
 * JSON-RPC notification method that carries browser download progress (SPEC §1.2). It is not a
 * run event: provisioning happens outside any run.
 */
export const PROVISIONING_PROGRESS_METHOD = 'engine.provisioning.progress';

export const ProvisioningProgressParamsSchema = z
  .object({
    /** The id `engine.provisioning.browser.install` returned. */
    downloadId: IdSchema,
    phase: BrowserDownloadPhaseSchema,
    /** Bytes received so far. */
    bytes: Count,
    /** Size of the download; null until known. */
    total: Count.nullable(),
    /** A short redacted reason, on `failed` only. */
    message: z.string().max(300).optional(),
  })
  .refine((progress) => progress.total === null || progress.bytes <= progress.total, {
    error: 'bytes received never exceed the total',
    path: ['bytes'],
  });
export type ProvisioningProgressParams = z.infer<typeof ProvisioningProgressParamsSchema>;
