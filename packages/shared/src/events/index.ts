import { z } from 'zod';
import { RunTargetSchema, type ContractRunModeSchema } from '../contract/methods.js';
import { FindingSchema, IdSchema, TimestampSchema } from '../domain/entities.js';
import {
  AxeStatusSchema,
  LogLevelSchema,
  PhaseEventStatusSchema,
  RunModeSchema,
  RunPhaseSchema,
  ServiceStatusSchema,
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
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

/** The RunEvent union (SPEC §3.6). Every event is redacted before persistence and fan-out. */
export const RunEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('phase'),
    phase: RunPhaseSchema,
    status: PhaseEventStatusSchema,
    elapsedMs: Millis,
  }),
  z.object({ type: z.literal('log'), level: LogLevelSchema, message: z.string() }),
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
  z.object({ type: z.literal('llm_token'), callId: z.string(), token: z.string() }),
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
