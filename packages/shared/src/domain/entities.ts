import { z } from 'zod';
import { ScannerSummarySchema } from '../contract/methods.js';
import {
  AiRunPurposeSchema,
  AxeImpactSchema,
  AxeStatusSchema,
  EvidenceKindSchema,
  EvidenceOwnerKindSchema,
  FindingCategorySchema,
  FindingSourceSchema,
  FindingVerificationSchema,
  PatchStatusSchema,
  RunEventTypeSchema,
  RunModeSchema,
  RunPhaseSchema,
  RunStatusSchema,
  SeveritySchema,
  SpecOriginSchema,
  SpecRevisionReasonSchema,
  SpecStatusChangeReasonSchema,
  SpecStatusSchema,
  TestResultStatusSchema,
} from './enums.js';

// Row-level domain objects, one per table of the data model (SPEC §6). Field names are camelCase;
// nullable columns are `null` (never `undefined`) so that domain -> row -> domain is an identity.
// JSON columns hold structured values here; their exact shapes are refined in the phases that
// produce them (launch plan, TestSpec, health score, ...), until then they are any JSON value.

/** Any JSON value. */
export const JsonValueSchema = z.json();
export type JsonValue = z.infer<typeof JsonValueSchema>;

/** Entity identifier (UUID text, except `run_events.id`, which is an integer sequence). */
export const IdSchema = z.string().min(1).max(200);

/** Milliseconds since the Unix epoch. */
export const TimestampSchema = z.int().nonnegative();

const Count = z.int().nonnegative();

/**
 * Drops the given optional keys when they hold `null` or `undefined`, so absence is the one
 * canonical form: a parsed value, a reloaded row and its JSON serialisation all agree.
 */
function nonBlank(value: string | null): boolean {
  return value !== null && value.trim() !== '';
}

function dropAbsent(keys: readonly string[]): (value: unknown) => unknown {
  return (value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    const entries = Object.entries(value);
    const kept = entries.filter(
      ([key, item]) => !(keys.includes(key) && (item === null || item === undefined)),
    );
    return kept.length === entries.length ? value : Object.fromEntries(kept);
  };
}

export const ProjectSchema = z.object({
  id: IdSchema,
  /** Canonical absolute path of the project folder. */
  path: z.string().min(1),
  name: z.string(),
  fingerprint: z.string(),
  analysis: JsonValueSchema.nullable(),
  launchPlan: JsonValueSchema.nullable(),
  createdAt: TimestampSchema,
  lastRunAt: TimestampSchema.nullable(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const WorkspaceTrustSchema = z.object({
  id: IdSchema,
  canonicalPath: z.string().min(1),
  scriptsHash: z.string(),
  /** Null when the folder has no lockfile. */
  lockfileHash: z.string().nullable(),
  trustedAt: TimestampSchema,
  revokedAt: TimestampSchema.nullable(),
});
export type WorkspaceTrust = z.infer<typeof WorkspaceTrustSchema>;

export const RunSchema = z.preprocess(
  dropAbsent(['scanner']),
  z.object({
    id: IdSchema,
    /** Null for an attach run without a project folder (SPEC §4.6). */
    projectId: IdSchema.nullable(),
    target: JsonValueSchema,
    /** The run's OriginSet (`scheme://host:port`). */
    origins: z.array(z.string()),
    mode: RunModeSchema,
    status: RunStatusSchema,
    phase: RunPhaseSchema,
    startedAt: TimestampSchema,
    finishedAt: TimestampSchema.nullable(),
    partial: z.boolean(),
    score: JsonValueSchema.nullable(),
    metrics: JsonValueSchema.nullable(),
    /**
     * What SCANNING did (`runs.scanner_json`). Absent until the run finishes and for runs stored
     * before the scanner existed. Canonical form is absent: parsing drops an explicit `null`.
     */
    scanner: ScannerSummarySchema.nullable().optional(),
  }),
);
export type Run = z.infer<typeof RunSchema>;

/** A persisted RunEvent; the payload has passed the redactor (SPEC §11.1). */
export const RunEventRecordSchema = z.object({
  id: z.int().positive(),
  runId: IdSchema,
  ts: TimestampSchema,
  type: RunEventTypeSchema,
  payload: JsonValueSchema,
});
export type RunEventRecord = z.infer<typeof RunEventRecordSchema>;

export const AxeViolationSchema = z.object({
  ruleId: z.string(),
  impact: AxeImpactSchema,
  nodes: Count,
});
export type AxeViolation = z.infer<typeof AxeViolationSchema>;

export const PageSchema = z.object({
  id: IdSchema,
  runId: IdSchema,
  url: z.string(),
  /** HTTP status of the document response; null when no response arrived. */
  documentStatus: z.int().min(0).max(999).nullable(),
  pageErrors: Count,
  consoleErrors: Count,
  httpErrorResponses: Count,
  transportFailures: Count,
  axeStatus: AxeStatusSchema,
  axeViolations: z.array(AxeViolationSchema),
  lcpMs: z.number().nonnegative().nullable(),
  cls: z.number().nonnegative().nullable(),
  ttfbMs: z.number().nonnegative().nullable(),
  screenshotPath: z.string().nullable(),
});
export type Page = z.infer<typeof PageSchema>;

/** A `test_specs` row. Identity is `id`; `slug` is unique per project (SPEC §6). */
export const TestSpecRecordSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  slug: z.string().regex(/^[a-z0-9-]{3,80}$/),
  origin: SpecOriginSchema,
  status: SpecStatusSchema,
  currentRevisionId: IdSchema.nullable(),
  createdRunId: IdSchema.nullable(),
  healedCount: Count,
  pendingHeal: JsonValueSchema.nullable(),
});
export type TestSpecRecord = z.infer<typeof TestSpecRecordSchema>;

/** An immutable revision of a spec's steps. */
export const SpecRevisionSchema = z.object({
  id: IdSchema,
  specId: IdSchema,
  revision: z.int().positive(),
  spec: JsonValueSchema,
  reason: SpecRevisionReasonSchema,
  createdRunId: IdSchema.nullable(),
  createdAt: TimestampSchema,
});
export type SpecRevision = z.infer<typeof SpecRevisionSchema>;

/**
 * One lifecycle transition of a spec (`spec_status_changes`): an append-only log, so History can
 * show when and why a spec was kept or retired. Rows are never updated.
 */
export const SpecStatusChangeSchema = z.object({
  id: IdSchema,
  specId: IdSchema,
  fromStatus: SpecStatusSchema,
  toStatus: SpecStatusSchema,
  reason: SpecStatusChangeReasonSchema,
  /** The run whose results caused the change; null for a manual change outside a run. */
  runId: IdSchema.nullable(),
  createdAt: TimestampSchema,
});
export type SpecStatusChange = z.infer<typeof SpecStatusChangeSchema>;

/** Locator fingerprint recorded from a passing result (SPEC §9.2). */
export const LocatorFingerprintSchema = z.object({
  id: IdSchema,
  specRevisionId: IdSchema,
  resultId: IdSchema,
  stepIndex: Count,
  fingerprint: JsonValueSchema,
  createdAt: TimestampSchema,
});
export type LocatorFingerprint = z.infer<typeof LocatorFingerprintSchema>;

export const TestResultSchema = z.object({
  id: IdSchema,
  runId: IdSchema,
  specRevisionId: IdSchema,
  status: TestResultStatusSchema,
  attempts: z.int().positive(),
  durationMs: Count.nullable(),
  failedStepIndex: Count.nullable(),
  errorMessage: z.string().nullable(),
  actionHistory: z.array(JsonValueSchema),
  healed: z.boolean(),
  heal: JsonValueSchema.nullable(),
});
export type TestResult = z.infer<typeof TestResultSchema>;

/** Evidence belongs to a run and to one owner (SPEC §6). */
export const EvidenceSchema = z.object({
  id: IdSchema,
  runId: IdSchema,
  ownerKind: EvidenceOwnerKindSchema,
  ownerId: IdSchema,
  kind: EvidenceKindSchema,
  /** A path under the run folder for files, otherwise inline (redacted) JSON text. */
  pathOrJson: z.string(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const ViewportSchema = z.object({
  width: z.int().positive(),
  height: z.int().positive(),
});
export type Viewport = z.infer<typeof ViewportSchema>;

export const VisualBaselineSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  pagePath: z.string(),
  viewport: ViewportSchema,
  imagePath: z.string(),
  approvedRunId: IdSchema.nullable(),
  createdAt: TimestampSchema,
});
export type VisualBaseline = z.infer<typeof VisualBaselineSchema>;

/** A fact tied to evidence (SPEC §8.4). */
export const ObservationSchema = z.object({
  text: z.string().max(300),
  evidenceIds: z.array(z.string()).min(1).max(5),
});
export type Observation = z.infer<typeof ObservationSchema>;

/** A persisted finding (SPEC §6, §8.4). */
export const FindingSchema = z.preprocess(
  dropAbsent(['verification']),
  z
    .object({
      id: IdSchema,
      runId: IdSchema,
      resultId: IdSchema.nullable(),
      pageId: IdSchema.nullable(),
      source: FindingSourceSchema,
      severity: SeveritySchema,
      confidence: z.number().min(0).max(1),
      category: FindingCategorySchema,
      title: z.string(),
      observations: z.array(ObservationSchema),
      hypothesis: z.string(),
      recommendation: z.string(),
      reproductionSteps: z.array(z.string()),
      patchDiff: z.string().nullable(),
      patchStatus: PatchStatusSchema,
      files: z.array(z.string()),
      critic: JsonValueSchema,
      groupKey: z.string(),
      ruleId: z.string().nullable(),
      target: z.string().nullable(),
      /**
       * Scanner and probe findings: how the finding was confirmed (SPEC §7). Absent for other
       * sources and for rows stored before the column existed. Canonical form is absent: parsing
       * drops an explicit `null` (SQL NULL reads back the same way).
       */
      verification: FindingVerificationSchema.nullable().optional(),
    })
    .superRefine((finding, ctx) => {
      if (
        (finding.source === 'scanner' || finding.source === 'probe') &&
        (finding.ruleId === null || finding.target === null)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'scanner and probe findings require ruleId and target',
          path: ['ruleId'],
        });
      }
      if (
        finding.category === 'security' &&
        (finding.source === 'scanner' || finding.source === 'probe') &&
        (!nonBlank(finding.ruleId) || !nonBlank(finding.target))
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'security scanner and probe findings require a nonblank ruleId and target',
          path: ['ruleId'],
        });
      }
      if (finding.source === 'visual' && (finding.pageId === null || finding.resultId !== null)) {
        ctx.addIssue({
          code: 'custom',
          message: 'visual findings are owned by a page and have no result',
          path: ['pageId'],
        });
      }
      if (finding.source === 'runner' && finding.resultId === null) {
        ctx.addIssue({
          code: 'custom',
          message: 'runner findings are owned by a result',
          path: ['resultId'],
        });
      }
    }),
);
export type Finding = z.infer<typeof FindingSchema>;

/** LLM call accounting; hashes and counters only, never prompts or keys (SPEC §3.5, §6). */
export const AiRunSchema = z.object({
  id: IdSchema,
  /** Null for calls outside a run (for example a connection test). */
  runId: IdSchema.nullable(),
  purpose: AiRunPurposeSchema,
  profileId: z.string(),
  providerOrigin: z.string(),
  model: z.string(),
  promptHash: z.string(),
  inputTokens: Count.nullable(),
  outputTokens: Count.nullable(),
  usageReported: z.boolean(),
  latencyMs: Count,
  tokensPerSec: z.number().nonnegative().nullable(),
  parseOk: z.boolean(),
  retryOf: IdSchema.nullable(),
});
export type AiRun = z.infer<typeof AiRunSchema>;

export const CalibrationSchema = z.object({
  id: IdSchema,
  profileId: z.string(),
  model: z.string(),
  machineId: z.string(),
  tokensPerSec: z.number().nonnegative(),
  estimated: z.boolean(),
  measuredAt: TimestampSchema,
});
export type Calibration = z.infer<typeof CalibrationSchema>;

/** A settings entry; never holds secrets (SPEC §11.1). */
export const SettingSchema = z.object({
  key: z.string().min(1).max(200),
  value: JsonValueSchema,
});
export type Setting = z.infer<typeof SettingSchema>;
