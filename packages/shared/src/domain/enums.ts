import { z } from 'zod';

// Every enum column of the data model (SPEC §6) is defined here once and reused by the
// drizzle schema in packages/core and by the engine API schemas. The `*Values` tuples feed
// drizzle's typed text columns and CHECK constraints.

/** Run depth and budget (SPEC §3.1). */
export const RunModeValues = ['quick', 'standard', 'deep'] as const;
export const RunModeSchema = z.enum(RunModeValues);
export type RunMode = z.infer<typeof RunModeSchema>;

/** RunOrchestrator states (SPEC §4.7), persisted in `runs.phase`. */
export const RunPhaseValues = [
  'idle',
  'discovering',
  'starting_app',
  'crawling',
  'planning',
  'generating',
  'running',
  'analyzing',
  'adapting',
  'scanning',
  'probing',
  'reporting',
  'done',
  'cancelled',
  'failed',
] as const;
export const RunPhaseSchema = z.enum(RunPhaseValues);
export type RunPhase = z.infer<typeof RunPhaseSchema>;

/**
 * Coarse lifecycle of a run (`runs.status`). The phase says where the run is; the status says
 * whether it is still going and how it ended. A run cut short by its deadline is `completed` with
 * `partial = true` (SPEC §3.1).
 */
export const RunStatusValues = ['pending', 'running', 'completed', 'cancelled', 'failed'] as const;
export const RunStatusSchema = z.enum(RunStatusValues);
export type RunStatus = z.infer<typeof RunStatusSchema>;

/** Status reported for a phase in a `phase` run event (SPEC §3.6). */
export const PhaseEventStatusValues = ['started', 'done', 'skipped'] as const;
export const PhaseEventStatusSchema = z.enum(PhaseEventStatusValues);
export type PhaseEventStatus = z.infer<typeof PhaseEventStatusSchema>;

/** `run_events.type`: the discriminant of the RunEvent union (SPEC §3.6). */
export const RunEventTypeValues = [
  'phase',
  'log',
  'service_status',
  'page_discovered',
  'test_started',
  'test_finished',
  'finding',
  'score_updated',
  'llm_token',
  'run_finished',
] as const;
export const RunEventTypeSchema = z.enum(RunEventTypeValues);
export type RunEventType = z.infer<typeof RunEventTypeSchema>;

export const LogLevelValues = ['info', 'warn', 'error'] as const;
export const LogLevelSchema = z.enum(LogLevelValues);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const ServiceStatusValues = ['starting', 'up', 'reused', 'failed'] as const;
export const ServiceStatusSchema = z.enum(ServiceStatusValues);
export type ServiceStatus = z.infer<typeof ServiceStatusSchema>;

/** `pages.axe_status`. */
export const AxeStatusValues = ['ok', 'failed', 'skipped'] as const;
export const AxeStatusSchema = z.enum(AxeStatusValues);
export type AxeStatus = z.infer<typeof AxeStatusSchema>;

/** axe-core impact levels; the a11y score counts `critical` and `serious` (SPEC §7). */
export const AxeImpactValues = ['minor', 'moderate', 'serious', 'critical'] as const;
export const AxeImpactSchema = z.enum(AxeImpactValues);
export type AxeImpact = z.infer<typeof AxeImpactSchema>;

/** `test_specs.origin`: provenance, set once and never changed (SPEC §5, §6). */
export const SpecOriginValues = ['smoke', 'openapi', 'llm', 'adaptive'] as const;
export const SpecOriginSchema = z.enum(SpecOriginValues);
export type SpecOrigin = z.infer<typeof SpecOriginSchema>;

/** `test_specs.status`: lifecycle, independent of the origin (SPEC §6). */
export const SpecStatusValues = ['active', 'kept', 'retired'] as const;
export const SpecStatusSchema = z.enum(SpecStatusValues);
export type SpecStatus = z.infer<typeof SpecStatusSchema>;

/** `spec_revisions.reason`. */
export const SpecRevisionReasonValues = ['created', 'heal_approved', 'edited'] as const;
export const SpecRevisionReasonSchema = z.enum(SpecRevisionReasonValues);
export type SpecRevisionReason = z.infer<typeof SpecRevisionReasonSchema>;

/** TestSpec category (SPEC §5). */
export const TestCategoryValues = [
  'smoke',
  'auth',
  'navigation',
  'form',
  'crud',
  'checkout',
  'api',
  'a11y',
  'custom',
] as const;
export const TestCategorySchema = z.enum(TestCategoryValues);
export type TestCategory = z.infer<typeof TestCategorySchema>;

/** TestSpec priority; drives the score weights (SPEC §7). */
export const TestPriorityValues = ['p0', 'p1', 'p2'] as const;
export const TestPrioritySchema = z.enum(TestPriorityValues);
export type TestPriority = z.infer<typeof TestPrioritySchema>;

/** `test_results.status`: the final status after retry (SPEC §6, §9.1). */
export const TestResultStatusValues = ['passed', 'failed', 'flaky', 'skipped', 'timeout'] as const;
export const TestResultStatusSchema = z.enum(TestResultStatusValues);
export type TestResultStatus = z.infer<typeof TestResultStatusSchema>;

/** `evidence.owner_kind`. */
export const EvidenceOwnerKindValues = ['result', 'page', 'finding'] as const;
export const EvidenceOwnerKindSchema = z.enum(EvidenceOwnerKindValues);
export type EvidenceOwnerKind = z.infer<typeof EvidenceOwnerKindSchema>;

/** `evidence.kind`. */
export const EvidenceKindValues = [
  'screenshot',
  'aria_snapshot',
  'console',
  'page_error',
  'http_response',
  'transport_failure',
  'stderr',
  'stack',
  'visual_diff',
] as const;
export const EvidenceKindSchema = z.enum(EvidenceKindValues);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

/** `findings.source` (SPEC §6). */
export const FindingSourceValues = [
  'runner',
  'catalog',
  'llm',
  'visual',
  'scanner',
  'probe',
] as const;
export const FindingSourceSchema = z.enum(FindingSourceValues);
export type FindingSource = z.infer<typeof FindingSourceSchema>;

/** `findings.severity` (SPEC §8.4). */
export const SeverityValues = ['critical', 'high', 'medium', 'low'] as const;
export const SeveritySchema = z.enum(SeverityValues);
export type Severity = z.infer<typeof SeveritySchema>;

/** `findings.category` (SPEC §8.4). */
export const FindingCategoryValues = [
  'functional',
  'backend',
  'frontend',
  'auth',
  'data',
  'config',
  'flaky',
  'a11y',
  'visual',
  'security',
] as const;
export const FindingCategorySchema = z.enum(FindingCategoryValues);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

/**
 * `findings.verification`: how a scanner or probe finding was confirmed (SPEC §6, §7). Exact
 * rules (headers, advisories, high-confidence patterns) are `deterministic`; the LLM verifier
 * moves low-confidence candidates to `llm_confirmed` or `llm_rejected`; anything it did not
 * settle stays `unverified`. Null for findings of other sources.
 */
export const FindingVerificationValues = [
  'deterministic',
  'llm_confirmed',
  'llm_rejected',
  'unverified',
] as const;
export const FindingVerificationSchema = z.enum(FindingVerificationValues);
export type FindingVerification = z.infer<typeof FindingVerificationSchema>;

/**
 * Outcome of the scanner as a whole and of its SAST and header parts. `incomplete` means it ran
 * but stopped early (a limit, the deadline, cancel); the security sub-score is then n/a.
 */
export const ScannerStatusValues = ['completed', 'incomplete', 'not_run'] as const;
export const ScannerStatusSchema = z.enum(ScannerStatusValues);
export type ScannerStatus = z.infer<typeof ScannerStatusSchema>;

/** Why the scanner, its SAST walk or its header rules did not run (or stopped early). */
export const ScannerNotRunReasonValues = [
  'quick_mode',
  'no_project_folder',
  'app_not_started',
  'cancelled',
  'deadline',
] as const;
export const ScannerNotRunReasonSchema = z.enum(ScannerNotRunReasonValues);
export type ScannerNotRunReason = z.infer<typeof ScannerNotRunReasonSchema>;

/** Outcome of the dependency audit. Not running it never lowers the score. */
export const AuditStatusValues = ['completed', 'not_run', 'failed'] as const;
export const AuditStatusSchema = z.enum(AuditStatusValues);
export type AuditStatus = z.infer<typeof AuditStatusSchema>;

/** Why the dependency audit did not run (SPEC §4.4, §11.3). */
export const AuditNotRunReasonValues = [
  'no_consent',
  'registry_changed',
  'registry_unresolved',
  'untrusted',
  'no_project_folder',
  'no_lockfile',
  'unsupported_package_manager',
  'quick_mode',
  'cancelled',
  'deadline',
  'timeout',
] as const;
export const AuditNotRunReasonSchema = z.enum(AuditNotRunReasonValues);
export type AuditNotRunReason = z.infer<typeof AuditNotRunReasonSchema>;

/** Package managers a dependency audit can be attempted with (Yarn Berry and bun are refused). */
export const AuditPackageManagerValues = ['npm', 'pnpm', 'yarn', 'bun'] as const;
export const AuditPackageManagerSchema = z.enum(AuditPackageManagerValues);
export type AuditPackageManager = z.infer<typeof AuditPackageManagerSchema>;

/**
 * The active security probes of a Deep run (SPEC §9.7), in the order PROBING runs them: the
 * rate-limit probe goes last because it is the only one with a side effect on the app (failed
 * logins of a synthetic user). A probe's status reuses {@link ScannerStatusValues}.
 */
export const ProbeIdValues = [
  'verbose_errors',
  'reflected_xss',
  'open_redirect',
  'idor',
  'auth_bypass',
  'rate_limit',
] as const;
export const ProbeIdSchema = z.enum(ProbeIdValues);
export type ProbeId = z.infer<typeof ProbeIdSchema>;

/**
 * Why PROBING as a whole, or one probe, did not run or stopped early. Run level: `mode` (not a
 * Deep run), `app_not_started`, `not_authorised` (no in-scope origin was managed or authorised),
 * `non_loopback` (only non-loopback origins), `deadline`, `cancelled`, `budget`. Probe level: the
 * surface had nothing to probe (`no_targets`), no test credentials (`no_credentials`), no login
 * spec or page (`no_login_page`), the probe login failed (`login_failed`), no logout action was
 * found (`no_logout`), or the shared request cap, the deadline or a cancel stopped it.
 */
export const ProbeNotRunReasonValues = [
  'mode',
  'app_not_started',
  'not_authorised',
  'non_loopback',
  'no_targets',
  'no_credentials',
  'no_login_page',
  'login_failed',
  'no_logout',
  'budget',
  'deadline',
  'cancelled',
] as const;
export const ProbeNotRunReasonSchema = z.enum(ProbeNotRunReasonValues);
export type ProbeNotRunReason = z.infer<typeof ProbeNotRunReasonSchema>;

/**
 * How one origin of the run was decided for probing (SPEC §4.6). In scope: started by this run
 * from a trusted workspace (`managed`), authorised before the run (`pre_authorised`), or during
 * it (`answered`). Out of scope: the user said no (`declined`), no answer arrived before PROBING
 * started (`not_answered`), the host is not loopback (`non_loopback`), or an authorised origin is
 * not one of the run's verified origins (`not_in_origin_set`). Never stored beyond the run.
 */
export const ProbeOriginStatusValues = [
  'managed',
  'pre_authorised',
  'answered',
  'declined',
  'not_answered',
  'non_loopback',
  'not_in_origin_set',
] as const;
export const ProbeOriginStatusSchema = z.enum(ProbeOriginStatusValues);
export type ProbeOriginStatus = z.infer<typeof ProbeOriginStatusSchema>;

/** `findings.patch_status`, set by the FindingCritic (SPEC §8.5). */
export const PatchStatusValues = ['applies', 'does_not_apply', 'rejected', 'none'] as const;
export const PatchStatusSchema = z.enum(PatchStatusValues);
export type PatchStatus = z.infer<typeof PatchStatusSchema>;

/** `ai_runs.purpose`: one value per kind of inference request (SPEC §3.2). */
export const AiRunPurposeValues = [
  'calibrate',
  'plan',
  'generate',
  'analyze_failure',
  'verify_finding',
] as const;
export const AiRunPurposeSchema = z.enum(AiRunPurposeValues);
export type AiRunPurpose = z.infer<typeof AiRunPurposeSchema>;

/**
 * `spec_status_changes.reason`: why a spec's lifecycle status moved (SPEC §3.4, §6).
 * `passed_runs` is the automatic promotion to `kept`; `route_gone` and `consecutive_failures` are
 * the automatic retirements; `manual` is any change made by the user.
 */
export const SpecStatusChangeReasonValues = [
  'passed_runs',
  'route_gone',
  'consecutive_failures',
  'manual',
] as const;
export const SpecStatusChangeReasonSchema = z.enum(SpecStatusChangeReasonValues);
export type SpecStatusChangeReason = z.infer<typeof SpecStatusChangeReasonSchema>;
