// Cross-module contract of the scanner (SPEC §4.7, §6, §7): the SAST walk, the response-header
// rules, the dependency audit, LLM verification and the orchestrator stage that ties them
// together. Producers emit `ScanCandidate`s; the ScannerRun turns them into `Finding`s
// (category `security`, source `scanner`) after verification and redaction.
//
// This module holds types and a few shared constants only. It must not import from `browser/`,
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

/** Which part of the scanner produced a candidate. */
export type ScanCandidateKind = 'sast' | 'headers' | 'audit';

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
 * A security issue found by a scanner part, before verification and before it becomes a finding.
 * Deduplicated by (`ruleId`, `target`): a producer emits one candidate per pair and lists the
 * occurrences in `observations` and `locations`.
 */
export interface ScanCandidate {
  readonly kind: ScanCandidateKind;
  /** `secrets.private-key`, `headers.missing-csp`, `deps.advisory:<id>`, ... */
  readonly ruleId: string;
  /**
   * What the rule fired on: a workspace-relative path (`/`) for SAST and advisories (the
   * lockfile), `<origin>/` for header rules, `origin + pathname` for an observed CORS response.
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
  /** Present for `secrets.*` rules only. */
  readonly secret?: SecretMetadata;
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
  /**
   * Every secret literal a `secrets.*` rule matched, raw. The caller adds them to the run redactor
   * (`addSecrets`) before it builds any finding, event, prompt or log line, then drops them.
   */
  readonly secretValues: readonly string[];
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

/** Outcome of the dependency audit. */
export interface AuditOutcome {
  readonly status: AuditStatus;
  /** Set when `not_run`. */
  readonly reason?: AuditNotRunReason;
  readonly packageManager?: AuditPackageManager;
  /** The consented origin the audit ran against (or the resolved one when not consented). */
  readonly registryOrigin?: string;
  /** Lockfile relative to the workspace root (`/`), the target of advisory candidates. */
  readonly lockfile?: string;
  /** Empty unless `completed`. */
  readonly advisories: readonly AuditAdvisory[];
  /** One per advisory and package: `deps.advisory:<id>`, deterministic, confidence 1. */
  readonly candidates: readonly ScanCandidate[];
  /** Short redacted reason of a `failed` audit. */
  readonly message?: string;
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

/** The redacted project context a verifier prompt shows for one candidate. */
export interface VerifyContext {
  /**
   * ±30 lines around the first location, each line redacted, token-capped and wrapped in
   * `<untrusted_project_content>`; for secret candidates only the metadata.
   */
  readonly text: string;
  /** Lines were dropped to fit the token cap. */
  readonly truncated: boolean;
}

/** One verification request. */
export interface VerifyFindingInput {
  /** An `unverified` candidate (confidence below {@link VERIFY_CONFIDENCE_THRESHOLD}). */
  readonly candidate: ScanCandidate;
  readonly context: VerifyContext;
  /** Calls that must stay available after this one; the parse retry respects them. Default 0. */
  readonly reserveAfter?: number;
}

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
