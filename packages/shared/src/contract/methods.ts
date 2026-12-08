import { z } from 'zod';

// This module imports only zod: the allowlist generator loads it directly with Node's type
// stripping, which does not resolve sibling `.js` specifiers to their `.ts` sources. Schemas the
// contract needs are therefore defined here; `events/` builds on them.

const ContractIdSchema = z.string().min(1).max(200);
const PathText = z.string().min(1).max(4096);

/** Same values as `RunModeValues` in domain/enums (checked at compile time in events/). */
export const ContractRunModeSchema = z.enum(['quick', 'standard', 'deep']);

/** What a run tests: a project Verdict launches, or an app that is already running (SPEC §4.6). */
export const RunTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('managed'), projectPath: PathText }),
  z.strictObject({
    kind: z.literal('attach'),
    url: z.string().min(1).max(2048),
    /** Optional folder for read-only discovery (routes, OpenAPI, source maps). */
    projectPath: PathText.optional(),
  }),
]);
export type RunTarget = z.infer<typeof RunTargetSchema>;

/** Workspace trust state (SPEC §4.8): `changed` means scripts or lockfile differ from the grant. */
export const WorkspaceTrustStateSchema = z.enum(['trusted', 'untrusted', 'changed']);
export type WorkspaceTrustState = z.infer<typeof WorkspaceTrustStateSchema>;

export const WorkspaceScriptSchema = z.object({
  /** Package directory relative to the root with `/` separators; `''` is the root package. */
  package: z.string(),
  name: z.string(),
  body: z.string(),
  /** Highlighted markers (`rm`, `curl`, `sudo`, `|`, `;`, `&&`); information, not a check. */
  markers: z.array(z.string()),
  /**
   * Against the active grant: `true` when the script is new or its body differs. Absent when the
   * folder has no grant or the grant predates the per-script comparison.
   */
  changed: z.boolean().optional(),
});
export type WorkspaceScript = z.infer<typeof WorkspaceScriptSchema>;

export const LaunchPreviewSchema = z.object({
  services: z.array(z.object({ name: z.string(), cwd: z.string(), command: z.string() })),
});
export type LaunchPreview = z.infer<typeof LaunchPreviewSchema>;

/** What the trust prompt shows: canonical path, scripts, launch plan and what changed. */
export const WorkspaceTrustStatusSchema = z.object({
  canonicalPath: z.string(),
  state: WorkspaceTrustStateSchema,
  scriptsHash: z.string(),
  lockfileHash: z.string().nullable(),
  scriptsChanged: z.boolean(),
  lockfileChanged: z.boolean(),
  trustedAt: z.int().nonnegative().nullable(),
  scripts: z.array(WorkspaceScriptSchema),
  /** Resolved launch commands; null when no launch plan could be derived. */
  launchPlan: LaunchPreviewSchema.nullable(),
  /** Scripts the active grant covered that no longer exist; absent like `changed`. */
  removedScripts: z.array(z.object({ package: z.string(), name: z.string() })).optional(),
});
export type WorkspaceTrustStatus = z.infer<typeof WorkspaceTrustStatusSchema>;

// Provider management (SPEC §3.5, §4.8, §10). An API key or a test credential travels only in the
// params of the method that stores it; no result carries one back, only whether one is stored and
// where it lives. Origins in results are WHATWG origins (`scheme://host[:port]`, default port
// omitted), the form `new URL(baseUrl).origin` gives.

/** Roles that pick their own profile and model. */
export const LlmRoleSchema = z.enum(['planner', 'analyzer']);
/** Where a profile's endpoint (or model) runs, which decides consent and the badge. */
export const EndpointLocalitySchema = z.enum(['local', 'user-trusted', 'cloud']);
export const ProviderAdapterSchema = z.enum(['ollama', 'openai-compatible', 'anthropic']);
/** Where a stored secret lives: the OS keyring, or memory for this session when there is none. */
export const SecretPersistenceSchema = z.enum(['keyring', 'session']);

const ProfileIdParam = z.string().min(1).max(100);
const ModelName = z.string().min(1).max(200);
const OriginParam = z.string().min(1).max(2048);

/** A provider profile as front ends see it: never its key, only whether one is stored. */
export const ProviderProfileInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  adapter: ProviderAdapterSchema,
  baseUrl: z.string(),
  locality: EndpointLocalitySchema,
  /** A key is stored for the profile's current origin. */
  keyStored: z.boolean(),
  builtIn: z.boolean(),
  /** Where a key for this profile is (or would be) kept. */
  keyStorage: SecretPersistenceSchema.optional(),
  /** The model a role gets when it picks this profile without naming one. */
  defaultModel: z.string().optional(),
});

/** A new profile (no `id`) or an edit of an existing one. The adapter of a profile is fixed. */
export const ProviderProfileDraftSchema = z.strictObject({
  id: ProfileIdParam.optional(),
  label: z.string().trim().min(1).max(80),
  adapter: ProviderAdapterSchema,
  baseUrl: z.string().trim().min(1).max(2048),
  /** Empty clears the default model. */
  defaultModel: z.string().trim().max(200).optional(),
});

export const ProviderModelInfoSchema = z.object({
  id: z.string(),
  /** Runs off the machine although the endpoint is loopback (Ollama cloud-backed models). */
  cloudBacked: z.boolean(),
});

export const RoleBindingSchema = z.object({
  profileId: ProfileIdParam,
  model: z.string().max(200),
});

/** `null`: the role has no model (Quick then runs deterministic checks only). */
export const RoleBindingsSchema = z.object({
  planner: RoleBindingSchema.nullable(),
  analyzer: RoleBindingSchema.nullable(),
});

export const CloudConsentStatusSchema = z.object({
  origin: z.string(),
  granted: z.boolean(),
  /** Epoch ms of the grant. */
  grantedAt: z.number().int().optional(),
});

export const ProviderTestResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    latencyMs: z.number().nonnegative(),
    /** The asked-for model is in the endpoint's model list (always true when none was named). */
    modelAvailable: z.boolean(),
  }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);

export const CalibrationEstimateSchema = z.object({
  tokensPerSec: z.number().nonnegative(),
  /** Calibrated generated-test estimate per mode (SPEC §3.5 `calibratedMaxTests`). */
  estimatedTests: z.partialRecord(ContractRunModeSchema, z.number().int().nonnegative()),
  /** Epoch ms of the measurement. */
  measuredAt: z.number().int(),
  /** The server reported no token usage; tokens were estimated from the text. */
  estimated: z.boolean(),
});

/** Test credentials (SPEC §10, §11.1): only whether they exist and where they live. */
export const TestCredentialsStatusSchema = z.object({
  stored: z.boolean(),
  persistence: SecretPersistenceSchema,
  /** Why secrets are kept for this session only, when they are. */
  sessionReason: z.string().nullable(),
});

// Run history, findings and failure bundles (SPEC §6, §8.6, §9.2). Front ends read stored runs
// only through these methods. Evidence is addressed by its id within a run, never by a path, and
// no result carries an absolute file path: evidence files are named relative to their run folder.
// Enum values repeat the shared domain enums (this module imports only zod); `history/` checks at
// compile time that both agree.

/** Ids a front end sends back: letters, digits, `-` and `_`, so none can act as a path. */
export const HistoryIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

export const ContractRunStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'cancelled',
  'failed',
]);
export const ContractRunPhaseSchema = z.enum([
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
]);
export const ContractTestResultStatusSchema = z.enum([
  'passed',
  'failed',
  'flaky',
  'skipped',
  'timeout',
]);
export const ContractEvidenceKindSchema = z.enum([
  'screenshot',
  'aria_snapshot',
  'console',
  'page_error',
  'http_response',
  'transport_failure',
  'stderr',
  'stack',
  'visual_diff',
]);
export const ContractEvidenceOwnerKindSchema = z.enum(['result', 'page', 'finding']);
export const ContractFindingSourceSchema = z.enum([
  'runner',
  'catalog',
  'llm',
  'visual',
  'scanner',
  'probe',
]);
export const ContractSeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export const ContractFindingCategorySchema = z.enum([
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
]);
export const ContractPatchStatusSchema = z.enum(['applies', 'does_not_apply', 'rejected', 'none']);
export const ContractSpecOriginSchema = z.enum(['smoke', 'openapi', 'llm', 'adaptive']);
export const ContractSpecStatusSchema = z.enum(['active', 'kept', 'retired']);
export const ContractSpecRevisionReasonSchema = z.enum(['created', 'heal_approved', 'edited']);
export const ContractAxeStatusSchema = z.enum(['ok', 'failed', 'skipped']);
export const ContractFindingVerificationSchema = z.enum([
  'deterministic',
  'llm_confirmed',
  'llm_rejected',
  'unverified',
]);
export const ContractScannerStatusSchema = z.enum(['completed', 'incomplete', 'not_run']);
export const ContractScannerNotRunReasonSchema = z.enum([
  'quick_mode',
  'no_project_folder',
  'app_not_started',
  'cancelled',
  'deadline',
]);
export const ContractAuditStatusSchema = z.enum(['completed', 'not_run', 'failed']);
export const ContractAuditNotRunReasonSchema = z.enum([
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
]);
export const ContractAuditPackageManagerSchema = z.enum(['npm', 'pnpm', 'yarn', 'bun']);
export const ContractProbeIdSchema = z.enum([
  'verbose_errors',
  'reflected_xss',
  'open_redirect',
  'idor',
  'auth_bypass',
  'rate_limit',
]);
export const ContractProbeNotRunReasonSchema = z.enum([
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
]);
export const ContractProbeOriginStatusSchema = z.enum([
  'managed',
  'pre_authorised',
  'answered',
  'declined',
  'not_answered',
  'non_loopback',
  'not_in_origin_set',
]);

const HistoryCount = z.int().nonnegative();
const HistoryEpoch = z.int().nonnegative();
const SubScore = z.number().min(0).max(1).nullable();

const ScoreWeight = z.number().min(0).max(1).nullable();

/** Weight per sub-score; `null` where the sub-score took no part in the overall score. */
export const ScoreWeightsSchema = z.object({
  functional: ScoreWeight,
  stability: ScoreWeight,
  a11y: ScoreWeight,
  security: ScoreWeight,
});

/** One security finding the scorer charged: once per (ruleId, target), after filtering. */
export const CountedSecurityFindingSchema = z.object({
  ruleId: z.string(),
  target: z.string(),
  severity: ContractSeveritySchema,
  penalty: z.number().min(0).max(1),
});

/** The security part of the breakdown, present when scanning was part of the run. */
export const SecurityBreakdownSchema = z.object({
  /** The scanner finished; otherwise nothing is counted and the sub-score is n/a. */
  completed: z.boolean(),
  /** The penalty applied, capped at 1: the security sub-score is `1 - penalty` when completed. */
  penalty: z.number().min(0).max(1),
  counted: z.array(CountedSecurityFindingSchema),
  /** High or critical findings stayed unverified: the sub-score may be better than the truth. */
  partial: z.boolean(),
  /** Unique (ruleId, target) pairs of unverified high or critical security findings. */
  unverifiedHigh: z.int().nonnegative(),
  /**
   * PROBING started but did not finish (deadline, cancel, request cap): `partial` is then true.
   * Probes that did not run never set it. Absent on breakdowns stored before probes existed.
   */
  probesIncomplete: z.boolean().optional(),
});

/** How the scorer arrived at its numbers; front ends display it and never recompute it. */
export const ScoreBreakdownSchema = z.object({
  /** The formula's weights before renormalisation (three weights without scanning, else four). */
  baseWeights: ScoreWeightsSchema,
  /** The weights actually used, renormalised over the available sub-scores; all `null` when n/a. */
  weights: ScoreWeightsSchema,
  security: SecurityBreakdownSchema.optional(),
});

/** The stored health score (SPEC §7); `null` sub-scores are n/a. */
export const RunScoreSchema = z.object({
  overall: SubScore,
  functional: SubScore,
  stability: SubScore,
  a11y: SubScore,
  security: SubScore,
  notes: z.array(z.string()),
  /** The scorer's breakdown; absent on scores stored before it was reported. */
  breakdown: ScoreBreakdownSchema.optional(),
});

/** What a run tested, without local paths: an attach run names its URL. */
export const RunTargetInfoSchema = z.object({
  kind: z.enum(['managed', 'attach']),
  url: z.string().nullable(),
});

/** Test results per status; `healed` counts results that passed with a heal. */
export const RunTestCountsSchema = z.object({
  total: HistoryCount,
  passed: HistoryCount,
  failed: HistoryCount,
  flaky: HistoryCount,
  skipped: HistoryCount,
  timeout: HistoryCount,
  healed: HistoryCount,
});

/** Findings per severity. */
export const FindingCountsSchema = z.object({
  total: HistoryCount,
  critical: HistoryCount,
  high: HistoryCount,
  medium: HistoryCount,
  low: HistoryCount,
});

/** One row of the runs list. */
export const RunListItemSchema = z.object({
  id: HistoryIdSchema,
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  target: RunTargetInfoSchema,
  mode: ContractRunModeSchema,
  status: ContractRunStatusSchema,
  phase: ContractRunPhaseSchema,
  startedAt: HistoryEpoch,
  finishedAt: HistoryEpoch.nullable(),
  partial: z.boolean(),
  score: RunScoreSchema.nullable(),
  tests: RunTestCountsSchema,
  findings: FindingCountsSchema,
});

/** `runs.list` paging: newest first; `nextCursor` is null on the last page. */
export const RunListCursorSchema = z.string().regex(/^\d{1,16}:[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

// Scanner (SPEC §4.7, §6, §7): what the SCANNING phase did, stored in `runs.scanner_json` and
// carried by the run summary. A `not_run` part always names its reason.

function reasonWhenNotRun(
  value: { status: string; reason?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.status === 'not_run' && value.reason === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'a part that did not run names its reason',
      path: ['reason'],
    });
  }
}

/** The SAST walk over the project folder. */
export const SastSummarySchema = z
  .object({
    status: ContractScannerStatusSchema,
    /** Required when `not_run` (`no_project_folder`, `quick_mode`); may explain `incomplete`. */
    reason: ContractScannerNotRunReasonSchema.optional(),
    /** Files parsed or searched by at least one rule. */
    filesScanned: HistoryCount,
    /** Files left out: over the per-file size cap, unreadable, or beyond a walk limit. */
    filesSkipped: HistoryCount,
    /** The walk stopped at the file-count or total-byte cap (status is then `incomplete`). */
    limitHit: z.enum(['files', 'bytes']).optional(),
  })
  .superRefine(reasonWhenNotRun);

/** The response-header rules over the crawled main documents. */
export const HeaderScanSummarySchema = z
  .object({
    status: ContractScannerStatusSchema,
    /** Required when `not_run` (`app_not_started`, `quick_mode`). */
    reason: ContractScannerNotRunReasonSchema.optional(),
  })
  .superRefine(reasonWhenNotRun);

/** Outcome of LLM verification over low-confidence candidates. */
export const VerificationCountsSchema = z.object({
  /** `llm_confirmed` findings (only those at confidence >= 0.8 count toward the score). */
  confirmed: HistoryCount,
  /** `llm_rejected` findings: kept, never counted. */
  rejected: HistoryCount,
  /** Candidates no call settled (no model, no calls left, uncertain, parse failure). */
  unverified: HistoryCount,
});

/** The dependency audit. */
export const AuditSummarySchema = z
  .object({
    status: ContractAuditStatusSchema,
    /** Required when `not_run`. */
    reason: ContractAuditNotRunReasonSchema.optional(),
    packageManager: ContractAuditPackageManagerSchema.optional(),
    /** The consented registry origin the audit ran (or would run) against. */
    registryOrigin: z.string().optional(),
    /** Advisories reported (after dropping `info`); present when `completed`. */
    advisories: HistoryCount.optional(),
    /** Short redacted reason of a `failed` audit. */
    message: z.string().max(300).optional(),
  })
  .superRefine(reasonWhenNotRun);

// Probes (SPEC §4.6, §9.7): what the PROBING phase of a Deep run did, carried inside the scanner
// summary (`runs.scanner_json`). A `not_run` part always names its reason.

/**
 * Requests each probe may send at most (core's `PROBE_CAPS` is this object). The rate-limit cap is
 * one navigation to the login page plus `PROBE_LOGIN_ATTEMPTS` submits.
 */
export const PROBE_REQUEST_CAPS = {
  verbose_errors: 12,
  reflected_xss: 16,
  open_redirect: 16,
  idor: 24,
  auth_bypass: 24,
  rate_limit: 21,
} as const satisfies Readonly<Record<z.infer<typeof ContractProbeIdSchema>, number>>;

/** Requests (HTTP, navigations, form submits) over all probes and origins of one run. */
export const PROBE_MAX_REQUESTS = 150;

/** Failed logins of the synthetic user sent by the rate-limit probe. */
export const PROBE_LOGIN_ATTEMPTS = 20;

/** Probes that submit the app's own login (and logout) forms, and so need POST. */
export const PROBE_LOGIN_PROBES = [
  'idor',
  'auth_bypass',
  'rate_limit',
] as const satisfies readonly z.infer<typeof ContractProbeIdSchema>[];

// The contract compiles without DOM or Node types; every runtime it loads in has the WHATWG URL.
const WhatwgUrl = (
  globalThis as unknown as {
    URL: new (input: string) => { readonly protocol: string; readonly origin: string };
  }
).URL;

/**
 * The canonical form (`new URL(value).origin`) of an http(s) origin, or null. Probe origins are
 * compared in this form, so `http://localhost:80` and `http://localhost` are one origin.
 */
export function canonicalProbeOrigin(value: string): string | null {
  let url: { readonly protocol: string; readonly origin: string };
  try {
    url = new WhatwgUrl(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url.origin;
}

/** Origins that may be probed: managed, or authorised before or during the run. */
const ELIGIBLE_ORIGIN_STATUSES: ReadonlySet<string> = new Set([
  'managed',
  'pre_authorised',
  'answered',
]);

/** One origin of the run and how it was decided for probing; only in-scope origins are probed. */
export const ProbeOriginDecisionSchema = z.object({
  /** An http(s) origin; compared in its canonical form. */
  origin: z.string().refine((value) => canonicalProbeOrigin(value) !== null, {
    error: 'not an http(s) origin',
  }),
  status: ContractProbeOriginStatusSchema,
});

/** One probe: its outcome, the requests it sent and the findings it reported. */
export const ProbeResultSummarySchema = z
  .object({
    id: ContractProbeIdSchema,
    status: ContractScannerStatusSchema,
    /** Required when `not_run`; may explain `incomplete` (`budget`, `deadline`, `cancelled`). */
    reason: ContractProbeNotRunReasonSchema.optional(),
    /**
     * HTTP requests, navigations and form submits charged to the probe, at most its cap. A probe
     * that did not run may still have spent some (a failed probe login).
     */
    requests: HistoryCount,
    /** Findings reported; zero when the probe did not run. */
    findings: HistoryCount,
  })
  .superRefine(reasonWhenNotRun)
  .superRefine((probe, ctx) => {
    if (probe.requests > PROBE_REQUEST_CAPS[probe.id]) {
      ctx.addIssue({
        code: 'custom',
        message: 'a probe sends no more than its cap',
        path: ['requests'],
      });
    }
    if (probe.status === 'not_run' && probe.findings !== 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'a probe that did not run reports no finding',
        path: ['findings'],
      });
    }
  });

/** PROBING as a whole. Incomplete probes mark the security score partial; `not_run` never does. */
export const ProbeSummarySchema = z
  .object({
    status: ContractScannerStatusSchema,
    /**
     * Required when `not_run` (`mode`, `app_not_started`, `not_authorised`, `non_loopback`); may
     * explain `incomplete` (`budget`, `deadline`, `cancelled`).
     */
    reason: ContractProbeNotRunReasonSchema.optional(),
    /** Every origin of the run with its probe decision, each canonical origin once. */
    origins: z.array(ProbeOriginDecisionSchema),
    /** One entry per probe, in run order; empty when PROBING did not start. */
    probes: z.array(ProbeResultSummarySchema),
    /** Requests sent over all probes and origins, at most `PROBE_MAX_REQUESTS`. */
    requests: HistoryCount,
  })
  .superRefine(reasonWhenNotRun)
  .superRefine((summary, ctx) => {
    const issue = (message: string, path: (string | number)[]): void => {
      ctx.addIssue({ code: 'custom', message, path });
    };
    const ids = new Set<string>();
    let charged = 0;
    for (const [index, probe] of summary.probes.entries()) {
      if (ids.has(probe.id)) issue('a probe is listed once', ['probes', index]);
      ids.add(probe.id);
      charged += probe.requests;
      if (probe.status === 'incomplete' && summary.status !== 'incomplete') {
        issue('an incomplete probe makes the probe phase incomplete', ['status']);
      }
      if (summary.status === 'not_run' && probe.status !== 'not_run') {
        issue('no probe ran when the probe phase did not run', ['probes', index, 'status']);
      }
    }
    if (charged > summary.requests) issue('per-probe requests exceed the total', ['requests']);
    if (summary.requests > PROBE_MAX_REQUESTS) {
      issue('probes send no more than the shared request cap', ['requests']);
    }
    if (summary.status === 'not_run' && summary.requests !== 0) {
      issue('a probe phase that did not run sent no request', ['requests']);
    }
    const origins = new Set<string>();
    let eligible = false;
    for (const [index, decision] of summary.origins.entries()) {
      const canonical = canonicalProbeOrigin(decision.origin);
      if (canonical === null) continue;
      if (origins.has(canonical)) issue('an origin is listed once', ['origins', index, 'origin']);
      origins.add(canonical);
      if (ELIGIBLE_ORIGIN_STATUSES.has(decision.status)) eligible = true;
    }
    if (!eligible && (summary.status !== 'not_run' || summary.requests > 0)) {
      issue('probes ran only against a managed or authorised origin', ['origins']);
    }
  });
export type ProbeOriginDecision = z.infer<typeof ProbeOriginDecisionSchema>;
export type ProbeResultSummary = z.infer<typeof ProbeResultSummarySchema>;
export type ProbeSummary = z.infer<typeof ProbeSummarySchema>;

/** The scanner as a whole; the security sub-score is computed only when `completed`. */
export const ScannerSummarySchema = z
  .object({
    status: ContractScannerStatusSchema,
    /** Required when `not_run` (`quick_mode`); may explain `incomplete` (`deadline`, `cancelled`). */
    reason: ContractScannerNotRunReasonSchema.optional(),
    sast: SastSummarySchema,
    headers: HeaderScanSummarySchema,
    verification: VerificationCountsSchema,
    audit: AuditSummarySchema,
    /**
     * PROBING (Deep runs; SPEC §9.7). Its status is independent of the scanner's: the refinements
     * below never look at it. Absent from runs that predate probes.
     */
    probes: ProbeSummarySchema.optional(),
  })
  .superRefine(reasonWhenNotRun)
  .superRefine((summary, ctx) => {
    // A capped or cut-short walk never validates as a completed scan (the security sub-score
    // would get full credit for skipped files). A skipped or failed audit does not count here.
    if (summary.sast.limitHit !== undefined && summary.sast.status !== 'incomplete') {
      ctx.addIssue({
        code: 'custom',
        message: 'a SAST walk that hit a limit is incomplete',
        path: ['sast', 'status'],
      });
    }
    const partIncomplete =
      summary.sast.status === 'incomplete' ||
      summary.sast.limitHit !== undefined ||
      summary.headers.status === 'incomplete';
    if (partIncomplete && summary.status !== 'incomplete') {
      ctx.addIssue({
        code: 'custom',
        message: 'an incomplete SAST walk or header check makes the scanner incomplete',
        path: ['status'],
      });
    }
  });
export type SastSummary = z.infer<typeof SastSummarySchema>;
export type HeaderScanSummary = z.infer<typeof HeaderScanSummarySchema>;
export type VerificationCounts = z.infer<typeof VerificationCountsSchema>;
export type AuditSummary = z.infer<typeof AuditSummarySchema>;
export type ScannerSummary = z.infer<typeof ScannerSummarySchema>;

/**
 * Security findings of the scanner or a probe are scored by (ruleId, target): both must be
 * present and nonblank. Other categories (legacy a11y scanner findings included) are not checked.
 */
export function securityKeys(
  finding: {
    source: string;
    category: string;
    ruleId?: string | null | undefined;
    target?: string | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (finding.category !== 'security') return;
  if (finding.source !== 'scanner' && finding.source !== 'probe') return;
  for (const key of ['ruleId', 'target'] as const) {
    const value = finding[key];
    if (typeof value !== 'string' || value.trim() === '') {
      ctx.addIssue({
        code: 'custom',
        message: `security ${finding.source} findings require a nonblank ${key}`,
        path: [key],
      });
    }
  }
}

/** Where the audit registry came from (SPEC §11.3): env > project `.npmrc`/`.yarnrc` > user `.npmrc` > default. */
export const AuditRegistrySourceSchema = z.enum([
  'env',
  'project_npmrc',
  'project_yarnrc',
  'user_npmrc',
  'default',
]);
export type AuditRegistrySource = z.infer<typeof AuditRegistrySourceSchema>;

/** What the dependency-audit consent dialog shows for a project folder. */
export const AuditStatusInfoSchema = z.object({
  /** The canonical folder; `engine.audit.consent.grant` sends it back unchanged. */
  canonicalPath: z.string(),
  /** The workspace is trusted; an untrusted folder is never audited. */
  trusted: z.boolean(),
  packageManager: ContractAuditPackageManagerSchema.nullable(),
  /** Lockfile relative to the workspace root with `/` separators; null when there is none. */
  lockfile: z.string().nullable(),
  /** The package manager and lockfile can be audited (not Yarn Berry, not bun, lockfile present). */
  supported: z.boolean(),
  /** The registry the audit would contact; null when it could not be resolved. */
  registry: z.object({ origin: z.string(), source: AuditRegistrySourceSchema }).nullable(),
  /** Why the registry could not be resolved (redacted); null when it was. */
  unresolvedReason: z.string().nullable(),
  /** The stored consent for this folder, whatever its origin. */
  consent: z.object({ registryOrigin: z.string(), grantedAt: HistoryEpoch }).nullable(),
  /** A stored consent exists for exactly the resolved registry origin. */
  consented: z.boolean(),
  /** What the dialog asks the user to agree to; empty when no registry was resolved. */
  consentText: z.string(),
});
export type AuditStatusInfo = z.infer<typeof AuditStatusInfoSchema>;

/** One stored dependency-audit consent (settings key `security.auditConsents`). */
export const AuditConsentInfoSchema = z.object({
  /** Canonical project folder. */
  projectPath: z.string(),
  registryOrigin: z.string(),
  packageManager: ContractAuditPackageManagerSchema,
  grantedAt: HistoryEpoch,
});
export type AuditConsentInfo = z.infer<typeof AuditConsentInfoSchema>;

/** A crawled page of a run. */
export const RunPageInfoSchema = z.object({
  id: z.string(),
  url: z.string(),
  documentStatus: z.int().min(0).max(999).nullable(),
  pageErrors: HistoryCount,
  consoleErrors: HistoryCount,
  httpErrorResponses: HistoryCount,
  transportFailures: HistoryCount,
  axeStatus: ContractAxeStatusSchema,
  /** Violated axe rules. */
  axeViolations: HistoryCount,
  lcpMs: z.number().nonnegative().nullable(),
  cls: z.number().nonnegative().nullable(),
  ttfbMs: z.number().nonnegative().nullable(),
  /** Read with `engine.evidence.read`. */
  screenshotEvidenceId: z.string().nullable(),
});

/** One test result of a run, with the spec revision it executed (SPEC §6). */
export const RunResultInfoSchema = z.object({
  id: HistoryIdSchema,
  specId: z.string(),
  slug: z.string(),
  title: z.string(),
  origin: ContractSpecOriginSchema,
  specStatus: ContractSpecStatusSchema,
  revisionId: z.string(),
  revision: z.int().positive(),
  /** The executed revision is still the spec's current one. */
  currentRevision: z.boolean(),
  status: ContractTestResultStatusSchema,
  attempts: z.int().positive(),
  durationMs: HistoryCount.nullable(),
  failedStepIndex: HistoryCount.nullable(),
  errorMessage: z.string().nullable(),
  healed: z.boolean(),
  /** This result's heal waits for approval (`engine.heals.*`): "passed with heal (pending)". */
  healPending: z.boolean(),
  findings: HistoryCount,
});

export const RunDetailSchema = z.object({
  summary: RunListItemSchema,
  origins: z.array(z.string()),
  metrics: z.json(),
  pages: z.array(RunPageInfoSchema),
  results: z.array(RunResultInfoSchema),
  findingsBySource: z.partialRecord(ContractFindingSourceSchema, HistoryCount),
  /** What SCANNING did; null for runs that stored none (older runs), absent from older engines. */
  scanner: ScannerSummarySchema.nullable().optional(),
});

export const FindingObservationSchema = z.object({
  text: z.string(),
  /** Evidence ids; the ones in the bundle's evidence index can be read. */
  evidenceIds: z.array(z.string()),
});

/** A stored finding as lists show it. */
export const FindingInfoSchema = z.object({
  id: z.string(),
  resultId: z.string().nullable(),
  pageId: z.string().nullable(),
  source: ContractFindingSourceSchema,
  severity: ContractSeveritySchema,
  confidence: z.number().min(0).max(1),
  category: ContractFindingCategorySchema,
  title: z.string(),
  observations: z.array(FindingObservationSchema),
  hypothesis: z.string(),
  recommendation: z.string(),
  reproductionSteps: z.array(z.string()),
  patchStatus: ContractPatchStatusSchema,
  /** A patch is stored and shown (never for a rejected patch). */
  hasPatch: z.boolean(),
  /** Verified workspace-relative files. */
  files: z.array(z.string()),
  ruleId: z.string().nullable(),
  target: z.string().nullable(),
  /** Scanner and probe findings: how the finding was confirmed; null or absent otherwise. */
  verification: ContractFindingVerificationSchema.nullable().optional(),
  /** The spec of the owning result, when there is one. */
  specSlug: z.string().nullable(),
  /** The owning page, when there is one. */
  pageUrl: z.string().nullable(),
});

/** One file patch as the FindingCritic checked it (SPEC §8.5). */
export const CriticFileResultSchema = z.object({
  /** Verified workspace-relative file; null when the header did not resolve to one. */
  file: z.string().nullable(),
  status: z.enum(['applies', 'does_not_apply', 'rejected']),
  reason: z.string().nullable(),
  hunks: HistoryCount,
});

export const CriticSummarySchema = z.object({
  /** Why the patch as a whole was rejected, if it was. */
  patchReason: z.string().nullable(),
  files: z.array(CriticFileResultSchema),
  droppedFiles: HistoryCount,
  droppedObservations: HistoryCount,
  confidence: z.object({
    original: z.number().nullable(),
    final: z.number().nullable(),
    adjustments: z.array(z.string()),
  }),
});

export const BundleFindingSchema = FindingInfoSchema.extend({
  /** Unified diff; null without a patch and for a rejected one (only the reason is shown). */
  patch: z.string().nullable(),
  critic: CriticSummarySchema.nullable(),
});

/** A mapped source position (SPEC §8.3); `file` is workspace-relative. */
export const BundleLocationSchema = z.object({
  file: z.string(),
  line: z.int().positive(),
  column: z.int().nonnegative(),
  source: z.enum(['browser', 'server']).nullable(),
  evidenceId: z.string().nullable(),
});

/** Mapped locations of a failure, or `unknown` (an opaque 500, an unmappable stack). */
export const BundleLocationsSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('mapped'), items: z.array(BundleLocationSchema).min(1) }),
  z.object({ status: z.literal('unknown') }),
]);

/** One readable evidence item; `name` is relative to the run folder, never an absolute path. */
export const EvidenceIndexEntrySchema = z.object({
  id: z.string(),
  kind: ContractEvidenceKindSchema,
  ownerKind: ContractEvidenceOwnerKindSchema,
  ownerId: z.string(),
  storage: z.enum(['file', 'inline']),
  name: z.string().nullable(),
  /** Size in bytes; null when the file is missing or not a plain file in the run folder. */
  bytes: HistoryCount.nullable(),
  available: z.boolean(),
});

/** One entry of the step timeline the runner recorded (SPEC §5.2). */
export const ActionHistoryEntryInfoSchema = z.object({
  t: HistoryEpoch,
  phase: z.enum(['before', 'after']),
  stepIndex: HistoryCount,
  action: z.string(),
  target: z.string().nullable(),
  ok: z.boolean().nullable(),
  durationMs: z.number().nonnegative().nullable(),
});

export const BundleStepSchema = z.object({
  index: HistoryCount,
  action: z.string(),
  /** The DSL step as executed (SPEC §5). */
  step: z.json(),
});

/** The failure bundle of one test result (SPEC §8.6). */
export const FailureBundleSchema = z.object({
  runId: z.string(),
  resultId: z.string(),
  result: z.object({
    status: ContractTestResultStatusSchema,
    attempts: z.int().positive(),
    durationMs: HistoryCount.nullable(),
    failedStepIndex: HistoryCount.nullable(),
    errorMessage: z.string().nullable(),
    healed: z.boolean(),
    heal: z.json(),
  }),
  spec: z.object({
    specId: z.string(),
    slug: z.string(),
    title: z.string(),
    origin: ContractSpecOriginSchema,
    status: ContractSpecStatusSchema,
    /** The immutable revision this result executed, even after later heals. */
    revisionId: z.string(),
    revision: z.int().positive(),
    reason: ContractSpecRevisionReasonSchema,
    currentRevisionId: z.string().nullable(),
    steps: z.array(BundleStepSchema),
  }),
  actionHistory: z.array(ActionHistoryEntryInfoSchema),
  failingStep: BundleStepSchema.extend({ error: z.string().nullable() }).nullable(),
  /** Most severe first. */
  findings: z.array(BundleFindingSchema),
  locations: BundleLocationsSchema,
  evidence: z.array(EvidenceIndexEntrySchema),
  screenshotEvidenceId: z.string().nullable(),
});

/** Content of one evidence item: redacted, size-capped text, or a screenshot as base64. */
export const EvidenceReadResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    evidenceId: z.string(),
    kind: ContractEvidenceKindSchema,
    content: z.discriminatedUnion('type', [
      z.object({
        type: z.literal('text'),
        text: z.string(),
        /** The text was cut at the size cap (after redaction). */
        truncated: z.boolean(),
        bytes: HistoryCount,
      }),
      z.object({
        type: z.literal('image'),
        mimeType: z.enum(['image/jpeg', 'image/png']),
        base64: z.string(),
        bytes: HistoryCount,
      }),
    ]),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['not_found', 'unavailable', 'too_large', 'unsupported']),
    message: z.string(),
  }),
]);

export const HealStepInfoSchema = z.object({
  stepIndex: HistoryCount,
  oldLocator: z.json(),
  newLocator: z.json(),
  /** Fingerprint identifiers the healed element agreed on (SPEC §9.2). */
  matched: z.array(z.string()),
});

/** A heal waiting for approval (SPEC §9.2). */
export const PendingHealInfoSchema = z.object({
  healId: z.string(),
  specId: z.string(),
  slug: z.string(),
  title: z.string(),
  baseRevisionId: z.string(),
  baseRevision: z.int().positive().nullable(),
  currentRevisionId: z.string().nullable(),
  /** The spec moved past the heal's base revision: it can only be rejected. */
  stale: z.boolean(),
  runId: z.string(),
  resultId: z.string(),
  createdAt: HistoryEpoch,
  steps: z.array(HealStepInfoSchema),
});

/** Heal ids are `<specId>:<resultId>`, so a decision applies only to the heal the user saw. */
export const HealIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}:[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

export const HealDecisionResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    specId: z.string(),
    /** The new revision an approval created; null for a rejection. */
    revisionId: z.string().nullable(),
    revision: z.int().positive().nullable(),
  }),
  z.object({
    ok: z.literal(false),
    /** `stale_heal`: the spec moved past the heal's revision, or another heal replaced it. */
    code: z.enum(['not_found', 'stale_heal']),
    message: z.string(),
  }),
]);

export const ContractRunSpecOutcomeSchema = z.object({
  resultId: z.string(),
  specRevisionId: z.string(),
  revision: z.int().positive(),
  status: ContractTestResultStatusSchema,
  healed: z.boolean(),
});

export const ContractHistoryDiffEntrySchema = z.object({
  specId: z.string(),
  slug: z.string(),
  before: ContractRunSpecOutcomeSchema.nullable(),
  after: ContractRunSpecOutcomeSchema.nullable(),
});

/** History diff between two runs of one project (SPEC §3.4). */
export const ContractHistoryDiffSchema = z.object({
  beforeRunId: z.string(),
  afterRunId: z.string(),
  fixed: z.array(ContractHistoryDiffEntrySchema),
  newFailures: z.array(ContractHistoryDiffEntrySchema),
  stillFailing: z.array(ContractHistoryDiffEntrySchema),
  newlyFlaky: z.array(ContractHistoryDiffEntrySchema),
});

export const RunDiffResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), diff: ContractHistoryDiffSchema }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['not_found', 'different_projects']),
    message: z.string(),
  }),
]);

/** A run exported as JSON (SPEC §6): redacted again on export, without local paths. */
export const RunExportSchema = z.object({
  format: z.literal('verdict.run'),
  version: z.literal(1),
  exportedAt: HistoryEpoch,
  engineVersion: z.string(),
  run: z.object({
    id: z.string(),
    project: z.object({ id: z.string(), name: z.string() }).nullable(),
    target: RunTargetInfoSchema,
    origins: z.array(z.string()),
    mode: ContractRunModeSchema,
    status: ContractRunStatusSchema,
    phase: ContractRunPhaseSchema,
    startedAt: HistoryEpoch,
    finishedAt: HistoryEpoch.nullable(),
    partial: z.boolean(),
    score: z.json(),
    metrics: z.json(),
    /** What SCANNING did; absent from older exports. */
    scanner: ScannerSummarySchema.nullable().optional(),
  }),
  pages: z.array(
    z.object({
      id: z.string(),
      url: z.string(),
      documentStatus: z.int().min(0).max(999).nullable(),
      pageErrors: HistoryCount,
      consoleErrors: HistoryCount,
      httpErrorResponses: HistoryCount,
      transportFailures: HistoryCount,
      axeStatus: ContractAxeStatusSchema,
      axeViolations: z.json(),
      lcpMs: z.number().nonnegative().nullable(),
      cls: z.number().nonnegative().nullable(),
      ttfbMs: z.number().nonnegative().nullable(),
      /** Screenshot file relative to the run folder. */
      screenshot: z.string().nullable(),
    }),
  ),
  /** The specs this run executed, with only the revisions it executed. */
  specs: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      origin: ContractSpecOriginSchema,
      status: ContractSpecStatusSchema,
      revisions: z.array(
        z.object({
          id: z.string(),
          revision: z.int().positive(),
          reason: ContractSpecRevisionReasonSchema,
          createdAt: HistoryEpoch,
          spec: z.json(),
        }),
      ),
    }),
  ),
  results: z.array(
    z.object({
      id: z.string(),
      specId: z.string(),
      specRevisionId: z.string(),
      status: ContractTestResultStatusSchema,
      attempts: z.int().positive(),
      durationMs: HistoryCount.nullable(),
      failedStepIndex: HistoryCount.nullable(),
      errorMessage: z.string().nullable(),
      actionHistory: z.array(z.json()),
      healed: z.boolean(),
      heal: z.json(),
    }),
  ),
  findings: z.array(
    z
      .object({
        id: z.string(),
        resultId: z.string().nullable(),
        pageId: z.string().nullable(),
        source: ContractFindingSourceSchema,
        severity: ContractSeveritySchema,
        confidence: z.number().min(0).max(1),
        category: ContractFindingCategorySchema,
        title: z.string(),
        observations: z.array(FindingObservationSchema),
        hypothesis: z.string(),
        recommendation: z.string(),
        reproductionSteps: z.array(z.string()),
        patchDiff: z.string().nullable(),
        patchStatus: ContractPatchStatusSchema,
        files: z.array(z.string()),
        critic: z.json(),
        groupKey: z.string(),
        ruleId: z.string().nullable(),
        target: z.string().nullable(),
        verification: ContractFindingVerificationSchema.nullable().optional(),
      })
      .superRefine(securityKeys),
  ),
  evidence: z.array(
    z.object({
      id: z.string(),
      ownerKind: ContractEvidenceOwnerKindSchema,
      ownerId: z.string(),
      kind: ContractEvidenceKindSchema,
      /** File evidence: its name relative to the run folder (contents are not embedded). */
      name: z.string().nullable(),
      /** Inline evidence: its JSON value. */
      inline: z.json().nullable(),
    }),
  ),
});

// Report sharing (SPEC §9.8): a read-only bundle of one run for people without Verdict, built on
// the JSON export. It never carries evidence (files or inline values: screenshots, ARIA snapshots,
// console, stderr, HTTP exchanges) or raw logs; findings cite evidence ids that are not included.

const ExportShape = RunExportSchema.shape;

/** The `report.json` of a shared report: the run export without evidence or screenshot names. */
export const SharedReportSchema = z.strictObject({
  format: z.literal('verdict.report'),
  version: z.literal(1),
  sharedAt: HistoryEpoch,
  engineVersion: z.string(),
  run: ExportShape.run,
  pages: z.array(ExportShape.pages.element.omit({ screenshot: true }).strict()),
  specs: ExportShape.specs,
  results: ExportShape.results,
  findings: ExportShape.findings,
});
export type SharedReport = z.infer<typeof SharedReportSchema>;

/** The files of a shared report, always these two names. */
export const ReportShareFileNameSchema = z.enum(['report.html', 'report.json']);

export const ReportShareFileSchema = z.object({
  name: ReportShareFileNameSchema,
  /** Absolute path of the written file, inside `directory`. */
  path: z.string(),
  bytes: z.int().nonnegative(),
});
export type ReportShareFile = z.infer<typeof ReportShareFileSchema>;

/**
 * A built share bundle, or why none was written. `not_found`: no such run. `invalid_destination`:
 * the destination is not an existing, writable folder reached without a link or junction.
 * `write_failed`: writing failed; nothing partial is left behind.
 */
export const ReportShareResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    /** The new folder the bundle was written to, created inside the destination. */
    directory: z.string(),
    files: z.array(ReportShareFileSchema).length(2),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['not_found', 'invalid_destination', 'write_failed']),
    message: z.string(),
  }),
]);
export type ReportShareResult = z.infer<typeof ReportShareResultSchema>;

/**
 * The shell's answer to `shell.runs.share`: the engine's result plus the folder the shell chose
 * (picked now or remembered). `cancelled`: the user dismissed the folder picker; nothing was
 * written and `folder` is `null`.
 */
export const ShellReportShareResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    directory: z.string(),
    files: z.array(ReportShareFileSchema).length(2),
    /** The destination folder the shell used; the shell remembers it for the next share. */
    folder: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['not_found', 'invalid_destination', 'write_failed', 'cancelled']),
    message: z.string(),
    folder: z.string().nullable(),
  }),
]);
export type ShellReportShareResult = z.infer<typeof ShellReportShareResultSchema>;

// Trust and consent history (SPEC §4.9): an append-only record of every trust, consent and
// approval decision. Entries name what was decided about (a canonical folder, an origin, or both)
// and never carry a secret, a script body or a prompt.

export const ConsentHistoryKindSchema = z.enum([
  'workspace_trust',
  'cloud_consent',
  'audit_consent',
  'mcp_approval',
  'probe_authorisation',
]);
export type ConsentHistoryKind = z.infer<typeof ConsentHistoryKindSchema>;

/**
 * `granted` and `revoked` for stored grants (workspace trust, cloud and audit consent);
 * `granted` and `declined` for one-run decisions (MCP approvals, probe authorisations).
 */
export const ConsentDecisionSchema = z.enum(['granted', 'revoked', 'declined']);
export type ConsentDecision = z.infer<typeof ConsentDecisionSchema>;

/** What an MCP client's user approved or declined through elicitation (SPEC §4.8). */
export const McpApprovalActionSchema = z.enum([
  'managed_launch',
  'deep_run',
  'risky_script',
  'reuse_listener',
]);
export type McpApprovalAction = z.infer<typeof McpApprovalActionSchema>;

const STORED_GRANT_KINDS: ReadonlySet<string> = new Set([
  'workspace_trust',
  'cloud_consent',
  'audit_consent',
]);

export const ConsentHistoryEntrySchema = z
  .object({
    id: HistoryIdSchema,
    /** Epoch ms of the decision. */
    at: HistoryEpoch,
    kind: ConsentHistoryKindSchema,
    decision: ConsentDecisionSchema,
    /** Canonical folder: workspace trust, audit consent, MCP approvals of a project. */
    path: z.string().nullable(),
    /**
     * WHATWG origin: cloud consent (provider), audit consent (registry), probe authorisation and
     * MCP approvals of an attached origin.
     */
    origin: z.string().nullable(),
    /** MCP approvals only: what was approved or declined. */
    action: McpApprovalActionSchema.nullable(),
    /** The run the decision was made for (one-run decisions), when there was one. */
    runId: HistoryIdSchema.nullable(),
  })
  .superRefine((entry, ctx) => {
    const issue = (message: string, path: string): void => {
      ctx.addIssue({ code: 'custom', message, path: [path] });
    };
    if (entry.path === null && entry.origin === null) {
      issue('an entry names a folder or an origin', 'origin');
    }
    const stored = STORED_GRANT_KINDS.has(entry.kind);
    if (stored && entry.decision === 'declined') {
      issue('a stored grant is granted or revoked', 'decision');
    }
    if (!stored && entry.decision === 'revoked') {
      issue('a one-run decision is granted or declined', 'decision');
    }
    if ((entry.kind === 'mcp_approval') !== (entry.action !== null)) {
      issue('only MCP approvals name an action, and they always do', 'action');
    }
  });
export type ConsentHistoryEntry = z.infer<typeof ConsentHistoryEntrySchema>;

/** `consentHistory.list` paging, newest first: `<at>:<id>` of the last entry of the page. */
export const ConsentHistoryCursorSchema = RunListCursorSchema;

// First-run provisioning (SPEC §1.2): host prerequisites for managed launch and the Playwright
// Chromium the app downloads into its data directory. Detection looks outside any project folder.

export const HostToolNameSchema = z.enum(['node', 'npm', 'pnpm', 'yarn', 'bun']);
export type HostToolName = z.infer<typeof HostToolNameSchema>;

/** One host tool: where it was found and its version, or that it is missing. */
export const HostToolStatusSchema = z.discriminatedUnion('found', [
  z.object({
    name: HostToolNameSchema,
    found: z.literal(true),
    /** Absolute path of the executable that would be used. */
    path: z.string(),
    /** As the tool reports it (`22.11.0`); null when it could not be read. */
    version: z.string().nullable(),
  }),
  z.object({ name: HostToolNameSchema, found: z.literal(false) }),
]);
export type HostToolStatus = z.infer<typeof HostToolStatusSchema>;

/**
 * The browser runs use. `app_data`: in the app data directory; `env`: a pre-provisioned
 * `PLAYWRIGHT_BROWSERS_PATH` (§11.3), never downloaded into.
 */
export const BrowserStatusSchema = z.object({
  state: z.enum(['installed', 'missing', 'downloading']),
  location: z.enum(['app_data', 'env']),
  /** The Chromium version the pinned Playwright needs. */
  expectedVersion: z.string(),
  /** The installed version; null unless `installed`. */
  installedVersion: z.string().nullable(),
  /** The download in progress, when `downloading`. */
  downloadId: ContractIdSchema.nullable(),
});
export type BrowserStatus = z.infer<typeof BrowserStatusSchema>;

export const ProvisioningStatusSchema = z.object({
  /** Node, then each package manager, in `HostToolNameSchema` order. */
  tools: z.array(HostToolStatusSchema),
  browser: BrowserStatusSchema,
  /** Node and at least one package manager were found: managed launch is possible. */
  managedLaunch: z.boolean(),
  /** Epoch ms of the detection. */
  checkedAt: HistoryEpoch,
});
export type ProvisioningStatus = z.infer<typeof ProvisioningStatusSchema>;

export const BrowserDownloadPhaseSchema = z.enum([
  'resolving',
  'downloading',
  'extracting',
  'verifying',
  'done',
  'failed',
  'cancelled',
]);
export type BrowserDownloadPhase = z.infer<typeof BrowserDownloadPhaseSchema>;

/** Starting the browser download: the download to follow, or why none started. */
export const BrowserInstallResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    /** Progress arrives as `engine.provisioning.progress` with this id; null when installed. */
    downloadId: ContractIdSchema.nullable(),
    /** The expected version was already installed; nothing is downloaded. */
    alreadyInstalled: z.boolean(),
  }),
  z.object({
    ok: z.literal(false),
    /**
     * `env_managed`: `PLAYWRIGHT_BROWSERS_PATH` is set and Verdict does not write there.
     * `not_writable`: the app data directory cannot be written.
     */
    code: z.enum(['env_managed', 'not_writable']),
    message: z.string(),
  }),
]);
export type BrowserInstallResult = z.infer<typeof BrowserInstallResultSchema>;

/** One operation of an OpenAPI approval checklist (SPEC §9.4): method + path. */
export const OpenApiChecklistEntrySchema = z.object({
  /** `GET /items/{id}`: the identity an approval stores. */
  key: z.string(),
  method: z.string(),
  path: z.string(),
  operationId: z.string().nullable(),
  /** The path has parameters or the operation needs a required parameter. */
  hasParameters: z.boolean(),
  /** Pre-checked: an eligible GET without parameters. Everything else starts unchecked. */
  defaultChecked: z.boolean(),
  /** Why no `api_get` spec can be built (`not_get`, `parameter_without_value`, ...); null if eligible. */
  ineligible: z.string().nullable(),
});
export type OpenApiChecklistEntry = z.infer<typeof OpenApiChecklistEntrySchema>;

/**
 * A run asks to approve the GET operations of an attached or reused service (SPEC §9.4). It is
 * carried by a `log` event; the answer is `engine.run.openapiApproval.answer`.
 */
export const OpenApiApprovalRequestSchema = z.object({
  /** The service origin the operations would be called on. */
  origin: z.string(),
  checklist: z.array(OpenApiChecklistEntrySchema),
});
export type OpenApiApprovalRequest = z.infer<typeof OpenApiApprovalRequestSchema>;

/** Approved operation keys: GET only, at most the document's operation limit. */
const OpenApiOperationKeys = z
  .array(
    z
      .string()
      .max(2048)
      .regex(/^GET \//),
  )
  .max(2000);

/** The stored approval of one project and service origin. */
export const OpenApiApprovalInfoSchema = z.object({
  projectId: z.string(),
  origin: z.string(),
  operations: z.array(z.string()),
  approvedAt: HistoryEpoch,
});
export type OpenApiApprovalInfo = z.infer<typeof OpenApiApprovalInfoSchema>;

/** The request methods a probe may use; POST only to the app's own login and logout forms. */
export const ProbeMethodSchema = z.enum(['GET', 'HEAD', 'POST']);

/**
 * A run asks to authorise active security probes against an attached or reused loopback service
 * (SPEC §4.6). It is carried by a `log` event; the answer is
 * `engine.run.probeAuthorisation.answer`. The authorisation covers this run only. The disclosure
 * must match the probes it lists (core's `buildProbeAuthorisationRequest` derives it): each cap
 * is the probe's cap, POST is listed exactly when a login probe is, and the 20 synthetic login
 * attempts exactly when the rate-limit probe is.
 */
export const ProbeAuthorisationRequestSchema = z
  .object({
    /** The loopback origin the probes would send requests to. */
    origin: z.string().refine((value) => canonicalProbeOrigin(value) === value, {
      error: 'not a canonical http(s) origin',
    }),
    /** The run attached to the service, or found it already running and reused it. */
    kind: z.enum(['attached', 'reused']),
    /** The probes that would run, with their request caps (all share the run's request cap). */
    probes: z
      .array(z.object({ id: ContractProbeIdSchema, title: z.string(), maxRequests: HistoryCount }))
      .min(1),
    methods: z.array(ProbeMethodSchema),
    /** Failed logins of a synthetic `@example.invalid` user sent by the rate-limit probe. */
    loginAttempts: HistoryCount,
    /**
     * Estimated milliseconds until PROBING starts; an unanswered request is withdrawn shortly
     * after. Absent when no estimate exists (front ends then show no countdown).
     */
    answerByMs: z.number().nonnegative().optional(),
    /**
     * Known non-loopback destinations the service forwards requests to (a managed dev server's
     * proxy): probes sent to `origin` can reach them. Absent when none is known.
     */
    upstreams: z.array(z.string().min(1).max(2048)).max(8).optional(),
  })
  .superRefine((request, ctx) => {
    const issue = (message: string, path: (string | number)[]): void => {
      ctx.addIssue({ code: 'custom', message, path });
    };
    const ids = new Set<string>();
    for (const [index, probe] of request.probes.entries()) {
      if (ids.has(probe.id)) issue('a probe is listed once', ['probes', index]);
      ids.add(probe.id);
      if (probe.maxRequests !== PROBE_REQUEST_CAPS[probe.id]) {
        issue('a probe is listed with its own cap', ['probes', index, 'maxRequests']);
      }
    }
    const methods = new Set(request.methods);
    if (methods.size !== request.methods.length) issue('a method is listed once', ['methods']);
    const login = PROBE_LOGIN_PROBES.some((id) => ids.has(id));
    if (!methods.has('GET') || !methods.has('HEAD') || methods.has('POST') !== login) {
      issue('methods are GET and HEAD, plus POST exactly when a login probe runs', ['methods']);
    }
    const attempts = ids.has('rate_limit') ? PROBE_LOGIN_ATTEMPTS : 0;
    if (request.loginAttempts !== attempts) {
      issue('login attempts are listed exactly when the rate-limit probe runs', ['loginAttempts']);
    }
  });
export type ProbeAuthorisationRequest = z.infer<typeof ProbeAuthorisationRequestSchema>;

/** A PNG of a visual check (SPEC §9.5), base64-encoded. */
export const VisualImageSchema = z.object({
  mimeType: z.literal('image/png'),
  base64: z.string(),
  bytes: HistoryCount,
});
export type VisualImage = z.infer<typeof VisualImageSchema>;

const ProfileRef = z.strictObject({ profileId: ProfileIdParam });
const FolderParam = z.string().min(1).max(4096);
const ProfileModelRef = z.strictObject({ profileId: ProfileIdParam, model: ModelName });
const OriginRef = z.strictObject({ origin: OriginParam });

export type Exposure = 'renderer' | 'internal' | 'shell-local';

export function defineMethod<
  Name extends string,
  Params extends z.ZodType,
  Result extends z.ZodType,
  MethodExposure extends Exposure,
>(name: Name, definition: { params: Params; result: Result; exposure: MethodExposure }) {
  const { params, result, exposure } = definition;
  return Object.freeze({ name, params, result, exposure });
}

/**
 * Probe origins a run is given at its start: at most 8, each a loopback origin. A non-loopback or
 * malformed origin refuses the run (`invalid_target`).
 */
const ProbeOriginList = z.array(OriginParam).max(8);

/** The parameters every run start takes. */
const RunStartFields = {
  target: RunTargetSchema,
  mode: ContractRunModeSchema.default('quick'),
  /** Per-run confirmation of a non-loopback attach URL; the setting must also allow it. */
  confirmNonLoopback: z.boolean().optional(),
  /**
   * Loopback origins the user declined active security probes for in this run (SPEC §4.6): the
   * run records them `declined` and never asks about them. Declining wins over every grant.
   */
  probeDeclined: ProbeOriginList.optional(),
};

/**
 * Why a run start was refused; nothing was started. `node_missing`: a managed launch needs Node
 * on the host and none was found (SPEC §1.2); attach runs are never refused for it.
 */
export const RunRefusalCodeSchema = z.enum([
  'workspace_untrusted',
  'non_loopback_refused',
  'invalid_target',
  'node_missing',
]);

/** A refused run (untrusted folder, non-loopback URL, bad target, no Node) starts nothing. */
const RunStartResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), runId: ContractIdSchema }),
  z.object({ ok: z.literal(false), code: RunRefusalCodeSchema, message: z.string() }),
]);

/**
 * A run start with probe grants: the start fields plus the loopback origins authorised for active
 * security probes in this run only (Deep; SPEC §4.6). Never reachable from the renderer: the
 * desktop shell sends it after its native confirmation, the CLI and MCP from launch flags.
 */
const RunStartWithProbesParams = z.strictObject({
  ...RunStartFields,
  probeOrigins: ProbeOriginList.min(1),
});

/** The run and origin a probe authorisation answer is for. */
const ProbeQuestionRef = z.strictObject({ runId: ContractIdSchema, origin: OriginParam });

export const contract = Object.freeze({
  'engine.ping': defineMethod('engine.ping', {
    params: z.object({ message: z.string().max(200) }),
    result: z.object({
      message: z.string(),
      engineVersion: z.string(),
      receivedAt: z.number().int(),
    }),
    exposure: 'renderer',
  }),
  'engine.shutdown': defineMethod('engine.shutdown', {
    params: z.strictObject({}),
    result: z.object({ ok: z.literal(true) }),
    exposure: 'internal',
  }),
  /**
   * Starts a run; its events arrive as `engine.event` notifications (SPEC §3.6). It grants no
   * probe origin: `probeOrigins` is refused here (see `engine.run.startWithProbes`).
   */
  'engine.run.start': defineMethod('engine.run.start', {
    params: z.strictObject(RunStartFields),
    result: RunStartResultSchema,
    exposure: 'renderer',
  }),
  /**
   * Starts a run with probe origins authorised for it (SPEC §4.3, §4.6). Engine-only: the desktop
   * shell calls it after the user confirmed the origins in a native dialog
   * (`shell.run.startWithProbes`); the CLI and MCP call it in-process with their launch flags.
   */
  'engine.run.startWithProbes': defineMethod('engine.run.startWithProbes', {
    params: RunStartWithProbesParams,
    result: RunStartResultSchema,
    exposure: 'internal',
  }),
  'engine.run.cancel': defineMethod('engine.run.cancel', {
    params: z.strictObject({ runId: ContractIdSchema }),
    /** `false` when the run is unknown or already finished. */
    result: z.object({ cancelled: z.boolean() }),
    exposure: 'renderer',
  }),
  /**
   * The answer to a run's "model unreachable" question (SPEC §3.5): `proceed: true` continues
   * without a model, `false` stops the run (`cancelled`, with the reason). `accepted` is `false`
   * when the run is not waiting for an answer (unknown, finished, already answered or timed out).
   */
  'engine.run.llmFallback.answer': defineMethod('engine.run.llmFallback.answer', {
    params: z.strictObject({ runId: ContractIdSchema, proceed: z.boolean() }),
    result: z.object({ accepted: z.boolean() }),
    exposure: 'renderer',
  }),
  /**
   * The answer to a run's OpenAPI approval request (SPEC §9.4): the approved operation keys of
   * `origin`, stored for the project and used at once; `null` skips the operations for this run
   * (nothing is stored, the next attach run asks again). `accepted` is `false` when the run is not
   * waiting for that origin.
   */
  'engine.run.openapiApproval.answer': defineMethod('engine.run.openapiApproval.answer', {
    params: z.strictObject({
      runId: ContractIdSchema,
      origin: OriginParam,
      operations: OpenApiOperationKeys.nullable(),
    }),
    result: z.object({ accepted: z.boolean() }),
    exposure: 'renderer',
  }),
  /**
   * Declines a run's probe authorisation request (SPEC §4.6): `origin` is not probed in this run.
   * Only a decline is accepted here; an authorisation goes through the shell's native
   * confirmation (`shell.probeAuthorisation.confirm`). `accepted` is `false` when the run is not
   * waiting for that origin (unknown, finished, already answered or withdrawn).
   */
  'engine.run.probeAuthorisation.answer': defineMethod('engine.run.probeAuthorisation.answer', {
    params: z.strictObject({
      runId: ContractIdSchema,
      origin: OriginParam,
      authorise: z.literal(false),
    }),
    result: z.object({ accepted: z.boolean() }),
    exposure: 'renderer',
  }),
  /**
   * Authorises a run's pending probe question for `origin`, for this run only; nothing is stored
   * (SPEC §4.3, §4.6). Engine-only: the desktop shell calls it after the user confirmed the origin
   * in a native dialog. `accepted` is `false` when the run is not waiting for that origin.
   */
  'engine.run.probeAuthorisation.confirm': defineMethod('engine.run.probeAuthorisation.confirm', {
    params: ProbeQuestionRef,
    result: z.object({ accepted: z.boolean() }),
    exposure: 'internal',
  }),
  /**
   * The run's pending probe question for `origin`, or `null` when it is not waiting for one.
   * Engine-only: the desktop shell reads it to show the engine's own facts (such as known proxy
   * upstreams) in its native confirmation.
   */
  'engine.run.probeAuthorisation.pending': defineMethod('engine.run.probeAuthorisation.pending', {
    params: ProbeQuestionRef,
    result: z.object({ request: ProbeAuthorisationRequestSchema.nullable() }),
    exposure: 'internal',
  }),
  /** The stored OpenAPI approvals of a project, by service origin. */
  'engine.openapi.approvals.list': defineMethod('engine.openapi.approvals.list', {
    params: z.strictObject({ projectId: HistoryIdSchema }),
    result: z.object({ approvals: z.array(OpenApiApprovalInfoSchema) }),
    exposure: 'renderer',
  }),
  /** Reduces an existing approval to the supplied subset (an empty list revokes all operations). */
  'engine.openapi.approvals.set': defineMethod('engine.openapi.approvals.set', {
    params: z.strictObject({
      projectId: HistoryIdSchema,
      origin: OriginParam,
      operations: OpenApiOperationKeys,
    }),
    result: OpenApiApprovalInfoSchema,
    exposure: 'renderer',
  }),
  /** Forgets the approval; the next run on that origin asks again. */
  'engine.openapi.approvals.clear': defineMethod('engine.openapi.approvals.clear', {
    params: z.strictObject({ projectId: HistoryIdSchema, origin: OriginParam }),
    result: z.object({ cleared: z.boolean() }),
    exposure: 'renderer',
  }),
  /**
   * Approves the image a `visual` finding was raised for as the page's new baseline (SPEC §9.5).
   * The image is copied out of the run folder, so it survives deleting the run.
   */
  'engine.visual.approve': defineMethod('engine.visual.approve', {
    params: z.strictObject({ findingId: HistoryIdSchema, runId: HistoryIdSchema }),
    result: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), baselineId: z.string() }),
      z.object({
        ok: z.literal(false),
        code: z.enum(['not_found', 'not_visual', 'unavailable']),
        message: z.string(),
      }),
    ]),
    exposure: 'renderer',
  }),
  /**
   * One image of a visual finding in the requested run. Missing, unreadable and oversized
   * images return `null`. A finding outside the requested run returns `found: false`.
   */
  'engine.visual.images': defineMethod('engine.visual.images', {
    params: z.strictObject({
      findingId: HistoryIdSchema,
      runId: HistoryIdSchema,
      kind: z.enum(['baseline', 'candidate', 'diff']),
    }),
    result: z.object({
      found: z.boolean(),
      image: VisualImageSchema.nullable(),
    }),
    exposure: 'renderer',
  }),
  'engine.workspace.trustStatus': defineMethod('engine.workspace.trustStatus', {
    params: z.strictObject({ path: z.string().min(1).max(4096) }),
    result: WorkspaceTrustStatusSchema,
    exposure: 'renderer',
  }),
  /**
   * Records trust for the folder. The hashes are the ones the prompt showed; if the folder changed
   * since, nothing is recorded and the fresh status (not `trusted`) is returned, so the prompt is
   * shown again (SPEC §4.8).
   */
  'engine.workspace.trust': defineMethod('engine.workspace.trust', {
    params: z.strictObject({
      path: z.string().min(1).max(4096),
      /**
       * The canonical path the prompt showed. When given, nothing is recorded unless `path` still
       * resolves to exactly this folder.
       */
      canonicalPath: z.string().min(1).max(4096).optional(),
      scriptsHash: z.string().max(200),
      lockfileHash: z.string().max(200).nullable(),
    }),
    result: WorkspaceTrustStatusSchema,
    exposure: 'renderer',
  }),
  /**
   * The dependency audit of a project folder (SPEC §4.4, §11.3): package manager, lockfile, the
   * resolved registry and whether it is consented. Reads files only; contacts nothing.
   */
  'engine.audit.status': defineMethod('engine.audit.status', {
    params: z.strictObject({ path: FolderParam }),
    result: AuditStatusInfoSchema,
    exposure: 'renderer',
  }),
  /**
   * Records consent to audit the folder against exactly `registryOrigin`. Nothing is recorded
   * when the folder is untrusted, `path` no longer resolves to `canonicalPath`, or the freshly
   * resolved registry differs; the fresh status is returned either way.
   */
  'engine.audit.consent.grant': defineMethod('engine.audit.consent.grant', {
    params: z.strictObject({
      path: FolderParam,
      canonicalPath: FolderParam,
      registryOrigin: OriginParam,
    }),
    result: AuditStatusInfoSchema,
    exposure: 'renderer',
  }),
  /** Forgets the folder's audit consent; later runs report the audit as `not_run`. */
  'engine.audit.consent.revoke': defineMethod('engine.audit.consent.revoke', {
    params: z.strictObject({ path: FolderParam }),
    result: z.object({ revoked: z.boolean() }),
    exposure: 'renderer',
  }),
  /** Every stored audit consent, for the Settings list. */
  'engine.audit.consents.list': defineMethod('engine.audit.consents.list', {
    params: z.strictObject({}),
    result: z.object({ consents: z.array(AuditConsentInfoSchema) }),
    exposure: 'renderer',
  }),
  /**
   * The trust and consent history (SPEC §4.9), newest first, optionally of one kind. Read-only:
   * entries are appended by the decisions themselves and never edited or deleted here.
   */
  'engine.consentHistory.list': defineMethod('engine.consentHistory.list', {
    params: z.strictObject({
      kind: ConsentHistoryKindSchema.optional(),
      limit: z.int().min(1).max(200).default(50),
      cursor: ConsentHistoryCursorSchema.optional(),
    }),
    result: z.object({
      entries: z.array(ConsentHistoryEntrySchema),
      nextCursor: ConsentHistoryCursorSchema.nullable(),
    }),
    exposure: 'renderer',
  }),
  /**
   * Host prerequisites and the browser (SPEC §1.2), detected afresh on every call. Contacts
   * nothing; runs only the fixed version commands of the tools it finds.
   */
  'engine.provisioning.status': defineMethod('engine.provisioning.status', {
    params: z.strictObject({}),
    result: ProvisioningStatusSchema,
    exposure: 'renderer',
  }),
  /**
   * Starts downloading the Chromium the pinned Playwright needs into the app data directory
   * (SPEC §1.2, §11.3) and returns at once; progress arrives as `engine.provisioning.progress`.
   * While a download runs, the call returns that download's id instead of starting another.
   */
  'engine.provisioning.browser.install': defineMethod('engine.provisioning.browser.install', {
    params: z.strictObject({}),
    result: BrowserInstallResultSchema,
    exposure: 'renderer',
  }),
  /** Stops a download and removes its partial files; `false` when it is unknown or finished. */
  'engine.provisioning.browser.cancel': defineMethod('engine.provisioning.browser.cancel', {
    params: z.strictObject({ downloadId: ContractIdSchema }),
    result: z.object({ cancelled: z.boolean() }),
    exposure: 'renderer',
  }),
  /** Built-in profiles first, then custom ones. */
  'engine.providers.list': defineMethod('engine.providers.list', {
    params: z.strictObject({}),
    result: z.object({ profiles: z.array(ProviderProfileInfoSchema) }),
    exposure: 'renderer',
  }),
  /**
   * Adds a custom profile or edits one. A base URL on another origin clears the profile's key
   * binding before anything can use it; a plain-http non-loopback base URL is refused.
   */
  'engine.providers.save': defineMethod('engine.providers.save', {
    params: ProviderProfileDraftSchema,
    result: ProviderProfileInfoSchema,
    exposure: 'renderer',
  }),
  /**
   * Stores the key for the profile's current origin; it never comes back. With `origin` (the one
   * the key form showed), nothing is stored unless it is still the profile's current origin.
   */
  'engine.providers.setKey': defineMethod('engine.providers.setKey', {
    params: z.strictObject({
      profileId: ProfileIdParam,
      key: z.string().min(1).max(4096),
      origin: OriginParam.optional(),
    }),
    result: ProviderProfileInfoSchema,
    exposure: 'renderer',
  }),
  'engine.providers.removeKey': defineMethod('engine.providers.removeKey', {
    params: ProfileRef,
    result: ProviderProfileInfoSchema,
    exposure: 'renderer',
  }),
  /** The endpoint's model list; refused before consent for a cloud origin. */
  'engine.providers.models': defineMethod('engine.providers.models', {
    params: ProfileRef,
    result: z.object({ models: z.array(ProviderModelInfoSchema) }),
    exposure: 'renderer',
  }),
  /** `[Test connection]`: sends nothing to a cloud origin before its consent. */
  'engine.providers.test': defineMethod('engine.providers.test', {
    params: z.strictObject({ profileId: ProfileIdParam, model: ModelName.optional() }),
    result: ProviderTestResultSchema,
    exposure: 'renderer',
  }),
  'engine.providers.roles.get': defineMethod('engine.providers.roles.get', {
    params: z.strictObject({}),
    result: RoleBindingsSchema,
    exposure: 'renderer',
  }),
  /** Sets both roles; a role on a cloud profile or model needs the consent first. */
  'engine.providers.roles.set': defineMethod('engine.providers.roles.set', {
    params: z.strictObject({
      planner: RoleBindingSchema.nullable(),
      analyzer: RoleBindingSchema.nullable(),
    }),
    result: RoleBindingsSchema,
    exposure: 'renderer',
  }),
  'engine.providers.consent.status': defineMethod('engine.providers.consent.status', {
    params: OriginRef,
    result: CloudConsentStatusSchema,
    exposure: 'renderer',
  }),
  /** Records the consent for exactly this https origin (SPEC §4.8). */
  'engine.providers.consent.grant': defineMethod('engine.providers.consent.grant', {
    params: OriginRef,
    result: CloudConsentStatusSchema,
    exposure: 'renderer',
  }),
  /** Stops all use of the origin. */
  'engine.providers.consent.revoke': defineMethod('engine.providers.consent.revoke', {
    params: OriginRef,
    result: CloudConsentStatusSchema,
    exposure: 'renderer',
  }),
  /** `[Recalibrate]`: measures the model now (one completion, after consent for cloud). */
  'engine.providers.recalibrate': defineMethod('engine.providers.recalibrate', {
    params: ProfileModelRef,
    result: CalibrationEstimateSchema,
    exposure: 'renderer',
  }),
  /** The fresh cached calibration on this machine, or `null`; sends no request. */
  'engine.providers.calibration.get': defineMethod('engine.providers.calibration.get', {
    params: ProfileModelRef,
    result: CalibrationEstimateSchema.nullable(),
    exposure: 'renderer',
  }),
  /** Whether test credentials are stored; the credentials themselves never come back. */
  'engine.auth.credentials.get': defineMethod('engine.auth.credentials.get', {
    params: z.strictObject({}),
    result: TestCredentialsStatusSchema,
    exposure: 'renderer',
  }),
  'engine.auth.credentials.set': defineMethod('engine.auth.credentials.set', {
    params: z.strictObject({
      username: z.string().trim().min(1).max(320),
      password: z.string().min(1).max(1024),
    }),
    result: TestCredentialsStatusSchema,
    exposure: 'renderer',
  }),
  'engine.auth.credentials.clear': defineMethod('engine.auth.credentials.clear', {
    params: z.strictObject({}),
    result: TestCredentialsStatusSchema,
    exposure: 'renderer',
  }),
  /** Stored runs, newest first, optionally of one project. */
  'engine.runs.list': defineMethod('engine.runs.list', {
    params: z.strictObject({
      projectId: HistoryIdSchema.optional(),
      limit: z.int().min(1).max(100).default(50),
      cursor: RunListCursorSchema.optional(),
    }),
    result: z.object({ runs: z.array(RunListItemSchema), nextCursor: z.string().nullable() }),
    exposure: 'renderer',
  }),
  /** One run with its pages, results (and the revision each executed) and finding counts. */
  'engine.runs.get': defineMethod('engine.runs.get', {
    params: z.strictObject({ runId: HistoryIdSchema }),
    result: RunDetailSchema.nullable(),
    exposure: 'renderer',
  }),
  /** History diff between two runs of one project (SPEC §3.4). */
  'engine.runs.diff': defineMethod('engine.runs.diff', {
    params: z.strictObject({ before: HistoryIdSchema, after: HistoryIdSchema }),
    result: RunDiffResultSchema,
    exposure: 'renderer',
  }),
  /** The run as a redacted JSON document; saving it is the front end's job. */
  'engine.runs.export': defineMethod('engine.runs.export', {
    params: z.strictObject({ runId: HistoryIdSchema }),
    result: RunExportSchema.nullable(),
    exposure: 'renderer',
  }),
  /**
   * Writes a read-only redacted report of the run (SPEC §9.8): `report.html` and `report.json`
   * in a new folder created inside `destination`, an existing folder. Never evidence or logs.
   * Engine-only: the desktop shell sends it with a folder the user picked (`shell.runs.share`);
   * the CLI calls it in-process with its `--out` folder.
   */
  'engine.runs.share': defineMethod('engine.runs.share', {
    params: z.strictObject({ runId: HistoryIdSchema, destination: FolderParam }),
    result: ReportShareResultSchema,
    exposure: 'internal',
  }),
  /** Findings of a run, most severe first. */
  'engine.findings.list': defineMethod('engine.findings.list', {
    params: z.strictObject({ runId: HistoryIdSchema }),
    result: z.object({ findings: z.array(FindingInfoSchema) }),
    exposure: 'renderer',
  }),
  /** The failure bundle of one result (SPEC §8.6); null for an unknown result. */
  'engine.bundle.get': defineMethod('engine.bundle.get', {
    params: z.strictObject({ resultId: HistoryIdSchema }),
    result: FailureBundleSchema.nullable(),
    exposure: 'renderer',
  }),
  /** Reads one evidence item of a run by id; files resolve only inside that run's folder. */
  'engine.evidence.read': defineMethod('engine.evidence.read', {
    params: z.strictObject({ runId: HistoryIdSchema, evidenceId: HistoryIdSchema }),
    result: EvidenceReadResultSchema,
    exposure: 'renderer',
  }),
  /** Heals of a project waiting for approval (SPEC §9.2). */
  'engine.heals.list': defineMethod('engine.heals.list', {
    params: z.strictObject({ projectId: HistoryIdSchema }),
    result: z.object({ heals: z.array(PendingHealInfoSchema) }),
    exposure: 'renderer',
  }),
  /** Turns the heal into a new immutable spec revision. */
  'engine.heals.approve': defineMethod('engine.heals.approve', {
    params: z.strictObject({ healId: HealIdSchema }),
    result: HealDecisionResultSchema,
    exposure: 'renderer',
  }),
  /** Drops the heal; the spec keeps its revision. */
  'engine.heals.reject': defineMethod('engine.heals.reject', {
    params: z.strictObject({ healId: HealIdSchema }),
    result: HealDecisionResultSchema,
    exposure: 'renderer',
  }),
  'shell.pickFolder': defineMethod('shell.pickFolder', {
    params: z.strictObject({ title: z.string().max(120).optional() }),
    result: z.object({ path: z.string().nullable() }),
    exposure: 'shell-local',
  }),
  /**
   * Shares run `runId` as a read-only report (SPEC §9.8) into a folder the shell chooses: the
   * folder remembered from the last successful share, or, with `chooseFolder` or when none is
   * remembered, one the user picks in the native folder picker. The shell then sends
   * `engine.runs.share` itself; the renderer never names a destination.
   */
  'shell.runs.share': defineMethod('shell.runs.share', {
    params: z.strictObject({ runId: HistoryIdSchema, chooseFolder: z.boolean().optional() }),
    result: ShellReportShareResultSchema,
    exposure: 'shell-local',
  }),
  /** The folder the next `shell.runs.share` writes into, for display; `null` when none is remembered. */
  'shell.runs.shareFolder': defineMethod('shell.runs.shareFolder', {
    params: z.strictObject({}),
    result: z.object({ folder: z.string().nullable() }),
    exposure: 'shell-local',
  }),
  /**
   * Asks the user in a native shell dialog to authorise probes of `origin` for run `runId`; only
   * an explicit "Authorise" there sends `engine.run.probeAuthorisation.confirm`. `confirmed` is
   * `false` only when the user cancelled (nothing was sent); `accepted` is the engine's answer,
   * `false` without a dialog when the run no longer waits for that origin.
   */
  'shell.probeAuthorisation.confirm': defineMethod('shell.probeAuthorisation.confirm', {
    params: ProbeQuestionRef,
    result: z.object({ confirmed: z.boolean(), accepted: z.boolean() }),
    exposure: 'shell-local',
  }),
  /**
   * Asks the user in a native shell dialog to authorise probes of `probeOrigins` for a new Deep
   * run; only an explicit "Authorise" there sends `engine.run.startWithProbes` with these params.
   * `not_confirmed`: the user cancelled and no run was started.
   */
  'shell.run.startWithProbes': defineMethod('shell.run.startWithProbes', {
    params: RunStartWithProbesParams,
    result: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), runId: ContractIdSchema }),
      z.object({
        ok: z.literal(false),
        code: z.enum([...RunRefusalCodeSchema.options, 'not_confirmed']),
        message: z.string(),
      }),
    ]),
    exposure: 'shell-local',
  }),
});

export type MethodName = keyof typeof contract;
export type ParamsOf<N extends MethodName> = z.infer<(typeof contract)[N]['params']>;
export type ResultOf<N extends MethodName> = z.infer<(typeof contract)[N]['result']>;
