// Drizzle schema for the data model (SPEC §6). drizzle-kit reads this file to generate the
// migrations in packages/core/drizzle, so it imports only drizzle-orm and @verdict/shared.
//
// Conventions: ids are UUID text (run_events uses an integer sequence for ordered paging),
// timestamps are integer milliseconds since the epoch, booleans are 0/1 integers, `*_json`
// columns (and `axe_violations`, `viewport`) hold JSON text written by the row mappers.
// Enum columns carry a CHECK constraint built from the shared Zod enums.
import { sql, type SQL } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import {
  AiRunPurposeValues,
  AxeStatusValues,
  ConsentDecisionSchema,
  ConsentHistoryKindSchema,
  EvidenceKindValues,
  EvidenceOwnerKindValues,
  FindingCategoryValues,
  FindingSourceValues,
  FindingVerificationValues,
  McpApprovalActionSchema,
  PatchStatusValues,
  RunEventTypeValues,
  RunModeValues,
  RunPhaseValues,
  RunStatusValues,
  SeverityValues,
  SpecOriginValues,
  SpecRevisionReasonValues,
  SpecStatusChangeReasonValues,
  SpecStatusValues,
  TestResultStatusValues,
} from '@verdict/shared';

/** `column IN ('a', 'b', ...)`; the values come from the shared enums, never from input. */
/** Narrows a Zod 4 enum's `options` array to the non-empty tuple Drizzle's `enum` expects. */
function enumTuple<T extends string>(values: readonly T[]): [T, ...T[]] {
  const [first, ...rest] = values;
  if (first === undefined) throw new Error('enum column needs at least one value');
  return [first, ...rest];
}

const ConsentHistoryKindValues = enumTuple(ConsentHistoryKindSchema.options);
const ConsentDecisionValues = enumTuple(ConsentDecisionSchema.options);
const McpApprovalActionValues = enumTuple(McpApprovalActionSchema.options);

function oneOf(column: AnySQLiteColumn, values: readonly string[]): SQL {
  const list = values.map((value) => `'${value.replaceAll("'", "''")}'`).join(', ');
  return sql`${column} in (${sql.raw(list)})`;
}

export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    path: text('path').notNull(),
    name: text('name').notNull(),
    fingerprint: text('fingerprint').notNull(),
    analysisJson: text('analysis_json'),
    launchPlanJson: text('launch_plan_json'),
    createdAt: integer('created_at').notNull(),
    lastRunAt: integer('last_run_at'),
  },
  (t) => [uniqueIndex('projects_path_unique').on(t.path)],
);

export const workspaceTrust = sqliteTable(
  'workspace_trust',
  {
    id: text('id').primaryKey(),
    canonicalPath: text('canonical_path').notNull(),
    scriptsHash: text('scripts_hash').notNull(),
    lockfileHash: text('lockfile_hash'),
    trustedAt: integer('trusted_at').notNull(),
    revokedAt: integer('revoked_at'),
  },
  (t) => [index('workspace_trust_path_idx').on(t.canonicalPath)],
);

export const consentHistory = sqliteTable(
  'consent_history',
  {
    id: text('id').primaryKey(),
    at: integer('at').notNull(),
    kind: text('kind', { enum: ConsentHistoryKindValues }).notNull(),
    decision: text('decision', { enum: ConsentDecisionValues }).notNull(),
    path: text('path'),
    origin: text('origin'),
    action: text('action', { enum: McpApprovalActionValues }),
    // Retain the decision when its run is removed.
    runId: text('run_id'),
  },
  (t) => [
    index('consent_history_at_id_idx').on(t.at, t.id),
    index('consent_history_kind_at_id_idx').on(t.kind, t.at, t.id),
    check('consent_history_kind_check', oneOf(t.kind, ConsentHistoryKindValues)),
    check('consent_history_decision_check', oneOf(t.decision, ConsentDecisionValues)),
    check('consent_history_action_check', oneOf(t.action, McpApprovalActionValues)),
  ],
);

export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    targetJson: text('target_json').notNull(),
    originsJson: text('origins_json').notNull(),
    mode: text('mode', { enum: RunModeValues }).notNull(),
    status: text('status', { enum: RunStatusValues }).notNull(),
    phase: text('phase', { enum: RunPhaseValues }).notNull(),
    startedAt: integer('started_at').notNull(),
    finishedAt: integer('finished_at'),
    partial: integer('partial', { mode: 'boolean' }).notNull(),
    scoreJson: text('score_json'),
    metricsJson: text('metrics_json'),
    /** ScannerSummary of the run (SPEC §4.7); NULL for runs that stored none. */
    scannerJson: text('scanner_json'),
  },
  (t) => [
    index('runs_project_started_idx').on(t.projectId, t.startedAt),
    check('runs_mode_check', oneOf(t.mode, RunModeValues)),
    check('runs_status_check', oneOf(t.status, RunStatusValues)),
    check('runs_phase_check', oneOf(t.phase, RunPhaseValues)),
  ],
);

export const runEvents = sqliteTable(
  'run_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    ts: integer('ts').notNull(),
    type: text('type', { enum: RunEventTypeValues }).notNull(),
    payloadJson: text('payload_json').notNull(),
  },
  (t) => [
    index('run_events_run_id_idx').on(t.runId, t.id),
    check('run_events_type_check', oneOf(t.type, RunEventTypeValues)),
  ],
);

export const pages = sqliteTable(
  'pages',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    documentStatus: integer('document_status'),
    pageErrors: integer('page_errors').notNull(),
    consoleErrors: integer('console_errors').notNull(),
    httpErrorResponses: integer('http_error_responses').notNull(),
    transportFailures: integer('transport_failures').notNull(),
    axeStatus: text('axe_status', { enum: AxeStatusValues }).notNull(),
    axeViolations: text('axe_violations').notNull(),
    lcpMs: real('lcp_ms'),
    cls: real('cls'),
    ttfbMs: real('ttfb_ms'),
    screenshotPath: text('screenshot_path'),
  },
  (t) => [
    index('pages_run_id_idx').on(t.runId),
    check('pages_axe_status_check', oneOf(t.axeStatus, AxeStatusValues)),
  ],
);

export const testSpecs = sqliteTable(
  'test_specs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    origin: text('origin', { enum: SpecOriginValues }).notNull(),
    status: text('status', { enum: SpecStatusValues }).notNull(),
    currentRevisionId: text('current_revision_id').references(
      (): AnySQLiteColumn => specRevisions.id,
      { onDelete: 'set null' },
    ),
    createdRunId: text('created_run_id').references(() => runs.id, { onDelete: 'set null' }),
    healedCount: integer('healed_count').notNull(),
    pendingHealJson: text('pending_heal_json'),
  },
  (t) => [
    uniqueIndex('test_specs_project_slug_unique').on(t.projectId, t.slug),
    index('test_specs_project_status_idx').on(t.projectId, t.status),
    check('test_specs_origin_check', oneOf(t.origin, SpecOriginValues)),
    check('test_specs_status_check', oneOf(t.status, SpecStatusValues)),
  ],
);

export const specRevisions = sqliteTable(
  'spec_revisions',
  {
    id: text('id').primaryKey(),
    specId: text('spec_id')
      .notNull()
      .references((): AnySQLiteColumn => testSpecs.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    specJson: text('spec_json').notNull(),
    reason: text('reason', { enum: SpecRevisionReasonValues }).notNull(),
    createdRunId: text('created_run_id').references(() => runs.id, { onDelete: 'set null' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('spec_revisions_spec_revision_unique').on(t.specId, t.revision),
    check('spec_revisions_reason_check', oneOf(t.reason, SpecRevisionReasonValues)),
  ],
);

/** Append-only lifecycle log of `test_specs.status` (kept / retired, SPEC §3.4). */
export const specStatusChanges = sqliteTable(
  'spec_status_changes',
  {
    id: text('id').primaryKey(),
    specId: text('spec_id')
      .notNull()
      .references(() => testSpecs.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status', { enum: SpecStatusValues }).notNull(),
    toStatus: text('to_status', { enum: SpecStatusValues }).notNull(),
    reason: text('reason', { enum: SpecStatusChangeReasonValues }).notNull(),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('spec_status_changes_spec_idx').on(t.specId, t.createdAt),
    check('spec_status_changes_from_check', oneOf(t.fromStatus, SpecStatusValues)),
    check('spec_status_changes_to_check', oneOf(t.toStatus, SpecStatusValues)),
    check('spec_status_changes_reason_check', oneOf(t.reason, SpecStatusChangeReasonValues)),
  ],
);

export const testResults = sqliteTable(
  'test_results',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    specRevisionId: text('spec_revision_id')
      .notNull()
      .references(() => specRevisions.id, { onDelete: 'cascade' }),
    status: text('status', { enum: TestResultStatusValues }).notNull(),
    attempts: integer('attempts').notNull(),
    durationMs: integer('duration_ms'),
    failedStepIndex: integer('failed_step_index'),
    errorMessage: text('error_message'),
    actionHistoryJson: text('action_history_json').notNull(),
    healed: integer('healed', { mode: 'boolean' }).notNull(),
    healJson: text('heal_json'),
  },
  (t) => [
    index('test_results_run_id_idx').on(t.runId),
    index('test_results_spec_revision_id_idx').on(t.specRevisionId),
    check('test_results_status_check', oneOf(t.status, TestResultStatusValues)),
  ],
);

export const locatorFingerprints = sqliteTable(
  'locator_fingerprints',
  {
    id: text('id').primaryKey(),
    specRevisionId: text('spec_revision_id')
      .notNull()
      .references(() => specRevisions.id, { onDelete: 'cascade' }),
    resultId: text('result_id')
      .notNull()
      .references(() => testResults.id, { onDelete: 'cascade' }),
    stepIndex: integer('step_index').notNull(),
    fingerprintJson: text('fingerprint_json').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('locator_fingerprints_revision_step_idx').on(t.specRevisionId, t.stepIndex, t.createdAt),
  ],
);

export const evidence = sqliteTable(
  'evidence',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    ownerKind: text('owner_kind', { enum: EvidenceOwnerKindValues }).notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind', { enum: EvidenceKindValues }).notNull(),
    pathOrJson: text('path_or_json').notNull(),
  },
  (t) => [
    index('evidence_run_id_idx').on(t.runId),
    index('evidence_owner_idx').on(t.ownerKind, t.ownerId),
    check('evidence_owner_kind_check', oneOf(t.ownerKind, EvidenceOwnerKindValues)),
    check('evidence_kind_check', oneOf(t.kind, EvidenceKindValues)),
  ],
);

export const visualBaselines = sqliteTable(
  'visual_baselines',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    pagePath: text('page_path').notNull(),
    viewport: text('viewport').notNull(),
    imagePath: text('image_path').notNull(),
    approvedRunId: text('approved_run_id').references(() => runs.id, { onDelete: 'set null' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('visual_baselines_project_page_idx').on(t.projectId, t.pagePath)],
);

/**
 * The approved OpenAPI operation set of an attached or reused service (SPEC §9.4), one row per
 * project and service origin. `operations_json` is a JSON array of operation keys
 * (`GET /items/{id}`); an empty array is an explicit "approve nothing".
 */
export const openapiApprovals = sqliteTable(
  'openapi_approvals',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    origin: text('origin').notNull(),
    operationsJson: text('operations_json').notNull(),
    approvedAt: integer('approved_at').notNull(),
  },
  (t) => [uniqueIndex('openapi_approvals_project_origin_unique').on(t.projectId, t.origin)],
);

export const findings = sqliteTable(
  'findings',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    resultId: text('result_id').references(() => testResults.id, { onDelete: 'cascade' }),
    pageId: text('page_id').references(() => pages.id, { onDelete: 'cascade' }),
    source: text('source', { enum: FindingSourceValues }).notNull(),
    severity: text('severity', { enum: SeverityValues }).notNull(),
    confidence: real('confidence').notNull(),
    category: text('category', { enum: FindingCategoryValues }).notNull(),
    title: text('title').notNull(),
    observationsJson: text('observations_json').notNull(),
    hypothesis: text('hypothesis').notNull(),
    recommendation: text('recommendation').notNull(),
    reproductionStepsJson: text('reproduction_steps_json').notNull(),
    patchDiff: text('patch_diff'),
    patchStatus: text('patch_status', { enum: PatchStatusValues }).notNull(),
    filesJson: text('files_json').notNull(),
    criticJson: text('critic_json').notNull(),
    groupKey: text('group_key').notNull(),
    ruleId: text('rule_id'),
    target: text('target'),
    /** Scanner and probe findings only; NULL for other sources (SPEC §7). */
    verification: text('verification', { enum: FindingVerificationValues }),
  },
  (t) => [
    index('findings_run_id_idx').on(t.runId),
    index('findings_group_key_idx').on(t.groupKey),
    index('findings_rule_target_idx').on(t.ruleId, t.target),
    check('findings_source_check', oneOf(t.source, FindingSourceValues)),
    check('findings_severity_check', oneOf(t.severity, SeverityValues)),
    check('findings_category_check', oneOf(t.category, FindingCategoryValues)),
    check('findings_patch_status_check', oneOf(t.patchStatus, PatchStatusValues)),
    // NULL passes: `NULL in (...)` is not false.
    check('findings_verification_check', oneOf(t.verification, FindingVerificationValues)),
    check('findings_confidence_check', sql`${t.confidence} between 0 and 1`),
    check(
      'findings_scanner_target_check',
      sql`${t.source} not in ('scanner', 'probe') or (${t.ruleId} is not null and ${t.target} is not null)`,
    ),
    // Security findings of the scanner or a probe are scored by (rule_id, target): both nonblank.
    check(
      'findings_security_key_check',
      sql`${t.category} <> 'security' or ${t.source} not in ('scanner', 'probe') or (length(trim(${t.ruleId})) > 0 and length(trim(${t.target})) > 0)`,
    ),
    check('findings_runner_owner_check', sql`${t.source} <> 'runner' or ${t.resultId} is not null`),
    check(
      'findings_visual_owner_check',
      sql`${t.source} <> 'visual' or (${t.pageId} is not null and ${t.resultId} is null)`,
    ),
  ],
);

export const aiRuns = sqliteTable(
  'ai_runs',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').references(() => runs.id, { onDelete: 'cascade' }),
    purpose: text('purpose', { enum: AiRunPurposeValues }).notNull(),
    profileId: text('profile_id').notNull(),
    providerOrigin: text('provider_origin').notNull(),
    model: text('model').notNull(),
    promptHash: text('prompt_hash').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    usageReported: integer('usage_reported', { mode: 'boolean' }).notNull(),
    latencyMs: integer('latency_ms').notNull(),
    tokensPerSec: real('tokens_per_sec'),
    parseOk: integer('parse_ok', { mode: 'boolean' }).notNull(),
    retryOf: text('retry_of').references((): AnySQLiteColumn => aiRuns.id, {
      onDelete: 'set null',
    }),
  },
  (t) => [
    index('ai_runs_run_id_idx').on(t.runId),
    check('ai_runs_purpose_check', oneOf(t.purpose, AiRunPurposeValues)),
  ],
);

export const calibration = sqliteTable(
  'calibration',
  {
    id: text('id').primaryKey(),
    profileId: text('profile_id').notNull(),
    model: text('model').notNull(),
    machineId: text('machine_id').notNull(),
    tokensPerSec: real('tokens_per_sec').notNull(),
    estimated: integer('estimated', { mode: 'boolean' }).notNull(),
    measuredAt: integer('measured_at').notNull(),
  },
  (t) => [index('calibration_lookup_idx').on(t.profileId, t.model, t.machineId, t.measuredAt)],
);

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
});
