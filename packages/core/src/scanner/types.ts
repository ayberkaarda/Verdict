// Cross-module contract of the scanner (SPEC §4.7, §6, §7): the SAST walk, the response-header
// rules, the dependency audit, LLM verification and the orchestrator stage that ties them
// together. Producers emit `ScanCandidate`s; the ScannerRun turns them into `Finding`s
// (category `security`, source `scanner`) after verification and redaction.
//
// This module holds types, a few shared constants and two candidate guards only. It must not import from `browser/`,
// `orchestrator/` or the scanner implementations, so every one of them can depend on it.

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type {
  AuditNotRunReason,
  AuditPackageManager,
  AuditStatus,
  FindingVerification,
  LogLevel,
  RunMode,
  ScannerStatus,
  Severity,
} from '@verdict/shared';
import type { LlmCallRecord, LlmFailure } from '../ai/planner.js';
import type { WorkspaceTrustCheck } from '../policy/command-policy.js';
import type { PathPolicy } from '../policy/path-policy.js';
import type { ProcessTracker } from '../process/process-tracker.js';
import type { Redactor } from '../security/redactor.js';

// ---------------------------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------------------------

/**
 * Which part of the scanner produced a candidate. `secret` is the SAST walk's `secrets.*` rules:
 * a variant of its own so a secret can never take the source-excerpt path (see
 * {@link SecretScanCandidate}).
 */
export type ScanCandidateKind = 'sast' | 'secret' | 'headers' | 'audit';

/**
 * Candidates at or above this confidence are exact enough to count as `deterministic`; below it
 * they are LLM verification candidates (`unverified` until a verdict).
 */
export const VERIFY_CONFIDENCE_THRESHOLD = 0.8;

/** At most this many occurrences (observations, locations) are kept per candidate. */
export const MAX_CANDIDATE_OCCURRENCES = 8;

/** A source position of one occurrence. */
export interface ScanLocation {
  /** Workspace-relative path with `/` separators (never absolute). */
  readonly path: string;
  /** 1-based line. */
  readonly line: number;
  /** 1-based column. */
  readonly column: number;
}

/** One fact behind a candidate; becomes a finding observation. */
export interface ScanObservation {
  /**
   * At most 300 characters. Never contains a secret literal: describe it instead ("AWS access
   * key (20 chars) on line 12").
   */
  readonly text: string;
  /**
   * 1..5 pseudo evidence ids: `source:<relpath>:<line>` for project files (lockfiles included),
   * `url:<redacted url>` for crawled pages. The ScannerRun replaces `url:` ids with the page's
   * `page:<pageId>` when it stored that page.
   */
  readonly evidenceIds: readonly string[];
}

/**
 * Metadata of a secret-like literal. The verifier sees only this for secret candidates, never the
 * value or the surrounding lines.
 */
export interface SecretMetadata {
  /** The key or identifier the literal is assigned to (`apiKey`, `DB_PASSWORD`); null if none. */
  readonly identifier: string | null;
  /** Length of the literal in characters. */
  readonly length: number;
  /** Shannon entropy in bits per character. */
  readonly entropy: number;
  /** Character classes present in the literal. */
  readonly charClasses: readonly ('lower' | 'upper' | 'digit' | 'symbol')[];
  /** The provider a token format belongs to (`aws`, `github`, ...); null for generic literals. */
  readonly provider: string | null;
}

/**
 * Fields every candidate has. A security issue found by a scanner part, before verification and
 * before it becomes a finding. Deduplicated by (`ruleId`, `target`): a producer emits one
 * candidate per pair and lists the occurrences in `observations` and `locations`. Both keys are
 * nonblank (the domain schema and SQL refuse a blank one for security findings).
 */
export interface ScanCandidateBase {
  readonly kind: ScanCandidateKind;
  /** `secrets.private-key`, `headers.missing-csp`, `deps.advisory:<id>`, ... */
  readonly ruleId: string;
  /**
   * What the rule fired on: a workspace-relative path (`/`) for SAST, `<origin>/` for header
   * rules, `origin + pathname` for an observed CORS response, and `<lockfile relpath>#<package
   * name>` for advisories (one finding per advisory and package; the lockfile stays the
   * evidence, `source:<lockfile>:1`).
   */
  readonly target: string;
  readonly severity: Severity;
  /** 0..1, the rule's confidence before verification. */
  readonly confidence: number;
  /**
   * `deterministic` for exact rules (headers, advisories, patterns at or above
   * {@link VERIFY_CONFIDENCE_THRESHOLD}); `unverified` for LLM verification candidates.
   */
  readonly verification: Extract<FindingVerification, 'deterministic' | 'unverified'>;
  /** Short title, no secret literal. */
  readonly title: string;
  /** Why it is a problem. */
  readonly hypothesis: string;
  /** How to fix it. */
  readonly recommendation: string;
  /** Up to {@link MAX_CANDIDATE_OCCURRENCES}, in source or crawl order. */
  readonly observations: readonly ScanObservation[];
  /**
   * Source occurrences, up to {@link MAX_CANDIDATE_OCCURRENCES}; the first is the finding's
   * location (`path:line:column`). Empty for header rules.
   */
  readonly locations: readonly ScanLocation[];
}

/** A candidate of a `secrets.*` rule: metadata is required, the value never travels. */
export interface SecretScanCandidate extends ScanCandidateBase {
  readonly kind: 'secret';
  readonly ruleId: `secrets.${string}`;
  readonly secret: SecretMetadata;
}

/** Any other candidate (code rules, headers, advisories); never carries secret metadata. */
export interface PlainScanCandidate extends ScanCandidateBase {
  readonly kind: Exclude<ScanCandidateKind, 'secret'>;
  readonly secret?: never;
}

/** A scanner candidate, discriminated by `kind`. */
export type ScanCandidate = SecretScanCandidate | PlainScanCandidate;

/** Narrows to the secret variant. */
export function isSecretCandidate(candidate: ScanCandidate): candidate is SecretScanCandidate {
  return candidate.kind === 'secret';
}

/**
 * Refuses a candidate whose rule says secret but whose variant does not (or the reverse), so a
 * miswired producer fails loudly instead of sending source lines around a secret anywhere.
 */
export function assertCandidateVariant(candidate: ScanCandidate): void {
  const secretRule = candidate.ruleId.startsWith('secrets.');
  if (secretRule !== isSecretCandidate(candidate)) {
    throw new Error(`scanner candidate ${candidate.ruleId} has the wrong variant`);
  }
}

// ---------------------------------------------------------------------------------------------
// SAST
// ---------------------------------------------------------------------------------------------

/** Walk and size limits of the SAST walk (SPEC §4.7). */
export interface SastLimits {
  /** Files read at most; reaching it makes the walk `incomplete` (`limitHit: 'files'`). */
  readonly maxFiles: number;
  /** Bytes read at most over all files; reaching it makes the walk `incomplete` (`'bytes'`). */
  readonly maxTotalBytes: number;
  /** Larger files are skipped and counted in `filesSkipped`. */
  readonly maxFileBytes: number;
  /** Directory depth below the workspace root; deeper entries are not visited. */
  readonly maxDepth: number;
  /** Directory names never entered (`node_modules`, `.git`, `dist`, ...). */
  readonly ignoreDirs: readonly string[];
}

/** What the SAST walk needs. */
export interface SastInput {
  /** The project folder; all reads go through it (no symlinks followed). */
  readonly paths: PathPolicy;
  /** Aborting stops the walk and terminates the worker; the result is then `incomplete`. */
  readonly signal: AbortSignal;
  /** Defaults to `SAST_LIMITS`. */
  readonly limits?: SastLimits;
  /**
   * Receives every raw secret literal a `secrets.*` rule matched. `runSast` calls it before it
   * resolves (also when aborted), and the caller adds the values to the run redactor before it
   * builds any finding, event, prompt or log line. Raw values are never part of `SastResult`.
   */
  readonly registerSecrets: (values: readonly string[]) => void;
}

/** Outcome of the SAST walk. A missing project folder is decided by the caller (`not_run`). */
export interface SastResult {
  /** `incomplete` when a limit was hit or the walk was aborted. */
  readonly status: Extract<ScannerStatus, 'completed' | 'incomplete'>;
  /** Files parsed or searched by at least one rule. */
  readonly filesScanned: number;
  /** Files left out: too large, unreadable, or beyond a limit. */
  readonly filesSkipped: number;
  /** The cap that stopped the walk, if one did. */
  readonly limitHit?: 'files' | 'bytes';
  readonly candidates: readonly ScanCandidate[];
  /** Aborted before the walk finished. */
  readonly aborted: boolean;
}

// ---------------------------------------------------------------------------------------------
// Response headers
// ---------------------------------------------------------------------------------------------

/**
 * Security-relevant headers of a crawled page's main-document response, captured by the crawler.
 * Each value is redacted and capped at 512 characters; null when the header is absent. Repeated
 * headers are joined with `, `.
 */
export interface SecurityHeaderSnapshot {
  readonly contentSecurityPolicy: string | null;
  /**
   * A restrictive `frame-ancestors` directive is present in the page's own CSP, decided on the
   * full header before the value is capped (a directive past the cap still counts).
   */
  readonly frameAncestors: boolean;
  readonly xFrameOptions: string | null;
  readonly xContentTypeOptions: string | null;
  readonly strictTransportSecurity: string | null;
  readonly referrerPolicy: string | null;
  readonly accessControlAllowOrigin: string | null;
  readonly accessControlAllowCredentials: string | null;
}

/** The part of a crawled page the header rules read; `CrawledPage` satisfies it. */
export interface HeaderPageInput {
  /** Final URL after redirects (redacted). */
  readonly url: string;
  /**
   * `origin + pathname` of the final URL with secret path segments masked one by one (see
   * security/structural-key.ts); the header rules key findings on it. Absent: `url` is used.
   */
  readonly documentTarget?: string | null;
  /** Main-document HTTP status; only 2xx responses are checked. */
  readonly status: number | null;
  /** Absent or null when no headers were captured; such pages are skipped. */
  readonly documentHeaders?: SecurityHeaderSnapshot | null;
}

/** Outcome of the header rules over a run's crawled pages. */
export interface HeaderScanResult {
  /** `completed` once the pages were checked (even with no findings). */
  readonly status: Extract<ScannerStatus, 'completed'>;
  /** One per (rule, origin), plus observed CORS responses (target origin + pathname). */
  readonly candidates: readonly ScanCandidate[];
  /** Pages with a 2xx document response and captured headers. */
  readonly pagesChecked: number;
}

// ---------------------------------------------------------------------------------------------
// Dependency audit
// ---------------------------------------------------------------------------------------------

/** A stored dependency-audit consent (settings key `security.auditConsents`). */
export interface AuditConsentRecord {
  /** Canonical project folder. */
  readonly projectPath: string;
  /** Canonical registry origin (`scheme://host[:port]`). */
  readonly registryOrigin: string;
  readonly packageManager: AuditPackageManager;
  /** Epoch ms. */
  readonly grantedAt: number;
}

/**
 * Whether the audit of a project may contact a registry: stored consents plus session consents
 * (`--allow-audit-registry <origin>`), combined with `anyAuditConsent`.
 */
export interface AuditConsentCheck {
  /** The project may be audited against exactly this origin. */
  isConsented(projectPath: string, registryOrigin: string): boolean;
  /**
   * Origins consented for this project. Non-empty while `isConsented` is false means the registry
   * changed since the consent (`registry_changed` rather than `no_consent`).
   */
  consentedOrigins(projectPath: string): readonly string[];
}

/** The spawn the audit runner uses; `node:child_process` `spawn` fits, tests record calls. */
export type AuditSpawn = (
  file: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

/** Writes a log line of the run (redacted by the caller's logger). */
export type ScanLog = (level: LogLevel, message: string) => void;

/** What the ScannerRun hands to `ScannerStage.audit` for one run. */
export interface AuditStageInput {
  readonly mode: RunMode;
  /** The project folder; null for an attach run without one (`no_project_folder`). */
  readonly paths: PathPolicy | null;
  /** The run's workspace trust; an untrusted folder is `not_run` (`untrusted`). */
  readonly trust: WorkspaceTrustCheck;
  readonly redactor: Redactor;
  /** Cancel or deadline: kills the audit process tree within 2 s. */
  readonly signal: AbortSignal;
  /** The run's process tracker, so teardown also reaps a running audit. */
  readonly processTracker?: ProcessTracker;
  readonly log: ScanLog;
}

/** Everything `runDependencyAudit` needs: the stage input plus what the stage binds. */
export interface AuditRunInput extends AuditStageInput {
  readonly consents: AuditConsentCheck;
  /** Environment for registry resolution and the spawn. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Home folder for the user `.npmrc`. Default `os.homedir()`. */
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  /** Default `node:child_process` `spawn`. */
  readonly spawn?: AuditSpawn;
  /** Process timeout; default 60 s. */
  readonly timeoutMs?: number;
}

/** One advisory reported by the package manager (info level dropped, moderate as medium). */
export interface AuditAdvisory {
  /** Advisory id (GHSA id, npm advisory number) as text. */
  readonly id: string;
  readonly packageName: string;
  readonly severity: Severity;
  readonly title: string;
  /** Advisory URL; null when the report gives none. */
  readonly url: string | null;
  /** Affected version range as reported (`<1.2.3`). */
  readonly vulnerableRange: string;
}

/** Fields of every audit outcome. */
export interface AuditOutcomeBase {
  readonly status: AuditStatus;
  readonly packageManager?: AuditPackageManager;
  /** The consented origin the audit ran against (or the resolved one when not consented). */
  readonly registryOrigin?: string;
  /** Lockfile relative to the workspace root (`/`); advisory targets are `<lockfile>#<package>`. */
  readonly lockfile?: string;
  /** Empty unless `completed`. */
  readonly advisories: readonly AuditAdvisory[];
  /**
   * One per advisory and package: ruleId `deps.advisory:<id>`, target `<lockfile>#<package>`,
   * deterministic, confidence 1. Empty unless `completed`.
   */
  readonly candidates: readonly PlainScanCandidate[];
}

/** The audit ran and its report parsed (a non-zero exit with parsable JSON included). */
export interface AuditCompleted extends AuditOutcomeBase {
  readonly status: 'completed';
}

/** The audit was not attempted; `reason` says why (it never lowers the score). */
export interface AuditNotRun extends AuditOutcomeBase {
  readonly status: 'not_run';
  readonly reason: AuditNotRunReason;
}

/** The audit ran but produced no usable report. */
export interface AuditFailed extends AuditOutcomeBase {
  readonly status: 'failed';
  /** Short redacted reason. */
  readonly message?: string;
}

/** Outcome of the dependency audit, discriminated by `status`. */
export type AuditOutcome = AuditCompleted | AuditNotRun | AuditFailed;

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

/** The redacted project context a verifier prompt shows for one candidate. */
export interface VerifyContext {
  /**
   * ±30 lines around the first location, each line redacted, token-capped and wrapped in
   * `<untrusted_project_content>`. Never built for secret candidates.
   */
  readonly text: string;
  /** Lines were dropped to fit the token cap. */
  readonly truncated: boolean;
}

/**
 * One verification request of an `unverified` candidate (confidence below
 * {@link VERIFY_CONFIDENCE_THRESHOLD}), discriminated by `kind`: a code candidate comes with its
 * redacted source context; a secret candidate has no context field at all, the prompt shows
 * `candidate.secret` metadata only.
 */
export type VerifyFindingInput =
  | {
      readonly kind: 'code';
      readonly candidate: PlainScanCandidate;
      readonly context: VerifyContext;
      /** Calls that must stay available after this one; the parse retry respects them. Default 0. */
      readonly reserveAfter?: number;
    }
  | {
      readonly kind: 'secret';
      readonly candidate: SecretScanCandidate;
      /** Calls that must stay available after this one; the parse retry respects them. Default 0. */
      readonly reserveAfter?: number;
    };

/** The model's verdict, as validated. */
export type VerifyVerdict = 'vulnerable' | 'not_vulnerable' | 'uncertain';

/** Outcome of one verification, already applied to the candidate. */
export interface VerifyOutcome {
  /** Null when no usable answer arrived (no call, budget, refused, parse failure). */
  readonly verdict: VerifyVerdict | null;
  /** `llm_confirmed`, `llm_rejected`, or `unverified` (uncertain or no answer). */
  readonly verification: Extract<
    FindingVerification,
    'llm_confirmed' | 'llm_rejected' | 'unverified'
  >;
  /**
   * Confidence after applying the verdict: the model's for `llm_confirmed` (counted only at
   * >= 0.8), min(original, 1 - model's) for `llm_rejected`, the original otherwise.
   */
  readonly confidence: number;
  /** Redacted rationale, at most 300 characters; becomes an observation. Null without a verdict. */
  readonly rationale: string | null;
  /** Lines the model pointed at (at most 5). */
  readonly lines: readonly number[];
  /** Why no usable answer arrived; null with a verdict. */
  readonly failure: LlmFailure | null;
  /** One `ai_runs` record per request sent (purpose `verify_finding`). */
  readonly calls: readonly LlmCallRecord[];
}

// ---------------------------------------------------------------------------------------------
// Orchestrator stage
// ---------------------------------------------------------------------------------------------

/**
 * The scanner as a run stage (`RunStages.scanner`). `createDefaultStages` binds `runSast` and
 * `runDependencyAudit` (with the stored and session audit consents, spawn and process table).
 */
export interface ScannerStage {
  sast(input: SastInput): Promise<SastResult>;
  /** Absent: the audit is reported `not_run`. */
  audit?(input: AuditStageInput): Promise<AuditOutcome>;
}
