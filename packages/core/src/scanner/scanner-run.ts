// The scanner part of one run (SPEC §3.2, §4.7, §7): the SAST walk and the dependency audit start
// in the background right after DISCOVERING, while the app starts and is crawled; SCANNING (after
// ADAPTING) waits for them within the scan sub-budget, runs the response-header rules over the
// crawled main documents, has the LLM verify low-confidence candidates while calls are left, and
// reports every candidate as a finding (category `security`, source `scanner`). Secret literals the
// SAST rules matched join the run redactor as soon as the walk returns, before any finding, event,
// prompt or log line is built from its candidates. A deadline or cancel before the end of SCANNING
// still reports what was computed, and the scanner is then `incomplete` (security n/a).

import { randomUUID } from 'node:crypto';
import type {
  AuditSummary,
  Finding,
  HeaderScanSummary,
  LogLevel,
  RunMode,
  SastSummary,
  ScannerNotRunReason,
  ScannerStatus,
  ScannerSummary,
  VerificationCounts,
} from '@verdict/shared';
import type { WorkspaceTrustCheck } from '../policy/command-policy.js';
import type { PathPolicy } from '../policy/path-policy.js';
import type { Redactor } from '../security/redactor.js';
import { maskStructuralPath, structuralUrl } from '../security/structural-key.js';
import { scanSecurityHeaders } from './headers.js';
import {
  CandidateBuffer,
  MAX_SAST_SECRETS,
  MAX_SCAN_CANDIDATES,
  SEVERITY_RANK,
  registerSecret,
} from './limits.js';
import {
  isSecretCandidate,
  type AuditOutcome,
  type HeaderPageInput,
  type HeaderScanResult,
  type PlainScanCandidate,
  type SastResult,
  type ScanCandidate,
  type ScannerStage,
  type ScanObservation,
  type VerifyContext,
  type VerifyFindingInput,
  type VerifyOutcome,
} from './types.js';
import { buildVerifyContext } from './verify/index.js';

/** How long an aborted SAST walk or audit gets to return what it has. */
export const SCANNER_ABORT_GRACE_MS = 2_000;

/** Observation text cap (SPEC §6). */
const MAX_OBSERVATION_CHARS = 300;
/** Evidence ids per observation (SPEC §6). */
const MAX_EVIDENCE_IDS = 5;

/**
 * One verification request (a code candidate with its context, a secret candidate with its
 * metadata only), with the SCANNING sub-budget it runs in.
 */
export type ScannerVerifyInput = VerifyFindingInput & {
  /** The SCANNING sub-budget and the run's work signal. */
  readonly signal: AbortSignal;
  readonly phaseMs: number;
  /** `performance.now()` when SCANNING started. */
  readonly phaseStart: number;
};

/** What the run gives the scanner. */
export interface ScannerRunHost {
  readonly runId: string;
  readonly mode: RunMode;
  /**
   * The mode scans (`BUDGETS[mode].sast`). False: nothing runs and the summary is `not_run`
   * (`quick_mode`).
   */
  readonly enabled: boolean;
  /** Absent: SAST and audit cannot run (Quick runs without a scanner stage). */
  readonly stage: ScannerStage | undefined;
  /** The run's workspace trust; the audit refuses an untrusted folder. */
  readonly trust: WorkspaceTrustCheck;
  /** The run's work signal: global deadline and cancel. */
  readonly work: AbortSignal;
  /** The current run redactor (rebuilt when secrets are added). */
  redactor(): Redactor;
  /** Adds secret literals to the run redactor. */
  addSecrets(values: readonly string[]): void;
  log(level: LogLevel, text: string): void;
  /** Emits and persists one finding; `location` is its `path:line:column` or target. */
  report(finding: Finding, location: string): void;
  /** Whether a verification call can be made now (no calls are reserved for it). */
  availability(): Promise<'ready' | 'no_model' | 'no_calls'>;
  /** One `verify_finding` call; null when no model can be used. */
  verify(input: ScannerVerifyInput): Promise<VerifyOutcome | null>;
  /** The stored page id of a crawled (redacted) URL, for `url:` evidence ids. */
  pageIdFor?(url: string): string | undefined;
  /** Defaults to `buildVerifyContext` (code candidates only; secrets never get source lines). */
  verifyContext?(
    paths: PathPolicy,
    redactor: Redactor,
    candidate: PlainScanCandidate,
  ): Promise<VerifyContext>;
  /** Defaults to `scanSecurityHeaders`. */
  scanHeaders?(pages: readonly HeaderPageInput[]): HeaderScanResult;
}

export interface ScanInput {
  /** Crawled pages with their captured main-document headers (redacted). */
  readonly pages: readonly HeaderPageInput[];
  /** False when the app did not start: the header rules are `not_run` (`app_not_started`). */
  readonly appStarted: boolean;
  /** The SCANNING sub-budget, already capped by the time left. */
  readonly phaseMs: number;
}

/** A candidate on its way to becoming a finding. */
interface Pending {
  readonly candidate: ScanCandidate;
  /** Set once verification ran for it (or it was deterministic). */
  outcome: VerifyOutcome | null;
  reported: boolean;
}

function quickSummary(): ScannerSummary {
  return {
    status: 'not_run',
    reason: 'quick_mode',
    sast: { status: 'not_run', reason: 'quick_mode', filesScanned: 0, filesSkipped: 0 },
    headers: { status: 'not_run', reason: 'quick_mode' },
    verification: { confirmed: 0, rejected: 0, unverified: 0 },
    audit: { status: 'not_run', reason: 'quick_mode' },
  };
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolves when `promise` settles or `signal` aborts, whichever comes first. Never rejects. */
function settleWithin(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    promise.then(done, done);
  });
}

export class ScannerRun {
  private readonly host: ScannerRunHost;
  /** Aborts the background SAST walk and audit (scan budget end, teardown, deadline, cancel). */
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private background: Promise<void> | null = null;
  private started = false;
  private paths: PathPolicy | null = null;
  private sastResult: SastResult | null = null;
  private sastFailed = false;
  private auditOutcome: AuditOutcome | null = null;
  private auditError: string | null = null;
  private auditRunning = false;
  private sastRunning = false;
  private headers: HeaderScanSummary = { status: 'incomplete' };
  private headerPagesChecked = 0;
  private readonly candidates = new CandidateBuffer();
  private pending: Pending[] | null = null;
  private readonly sastSecrets = new Set<string>();
  private secretLimitHit = false;
  private readonly counts: { -readonly [K in keyof VerificationCounts]: number } = {
    confirmed: 0,
    rejected: 0,
    unverified: 0,
  };
  /** Set when SCANNING ended or the run finished; null before. */
  private outcome: { status: ScannerStatus; reason?: ScannerNotRunReason } | null = null;
  /** SCANNING ran (normally or cut short). */
  private scanned = false;

  constructor(host: ScannerRunHost) {
    this.host = host;
    this.signal = AbortSignal.any([host.work, this.controller.signal]);
  }

  /** The mode scans and a stage is present. */
  get active(): boolean {
    return this.host.enabled && this.host.stage !== undefined;
  }

  /** SCANNING ran, completely or not; the score then includes the scanner's findings. */
  get hasScanned(): boolean {
    return this.scanned;
  }

  /**
   * Starts the SAST walk and the dependency audit in the background (after DISCOVERING). `paths`
   * is null for an attach run without a project folder: both are then `not_run`.
   */
  startBackground(paths: PathPolicy | null): void {
    if (!this.active || this.started) return;
    this.started = true;
    this.paths = paths;
    const stage = this.host.stage;
    if (stage === undefined || paths === null) return;
    // The audit sees the run redactor as it is at each line, including secrets added later.
    const redactor: Redactor = {
      redact: (text) => this.host.redactor().redact(text),
      stream: () => this.host.redactor().stream(),
    };
    this.sastRunning = true;
    const sast = stage
      .sast({
        paths,
        signal: this.signal,
        // Called before the walk resolves: the literals join the redactor before anything is
        // built from the candidates (SPEC §4.7, §11.1).
        registerSecrets: (values) => {
          if (this.pending !== null || this.outcome !== null) return;
          const fresh: string[] = [];
          for (const value of values) {
            if (this.sastSecrets.has(value)) continue;
            if (registerSecret(this.sastSecrets, value, MAX_SAST_SECRETS)) fresh.push(value);
            else this.secretLimitHit = true;
          }
          if (fresh.length > 0) this.host.addSecrets(fresh);
        },
      })
      .then(
        (result) => {
          if (this.outcome === null) this.sastResult = result;
        },
        (error: unknown) => {
          this.sastFailed = true;
          if (!this.signal.aborted)
            this.host.log('warn', `the SAST walk failed: ${message(error)}`);
        },
      );
    const tasks: Promise<void>[] = [
      sast.finally(() => {
        this.sastRunning = false;
      }),
    ];
    if (stage.audit !== undefined) {
      this.auditRunning = true;
      const audit = stage
        .audit({
          mode: this.host.mode,
          paths,
          trust: this.host.trust,
          redactor,
          signal: this.signal,
          log: (level, text) => {
            this.host.log(level, text);
          },
        })
        .then(
          (outcome) => {
            if (this.outcome === null) this.auditOutcome = outcome;
          },
          (error: unknown) => {
            if (this.outcome !== null) return;
            this.auditError = this.host.redactor().redact(message(error));
            this.host.log('warn', `the dependency audit failed: ${this.auditError}`);
          },
        )
        .finally(() => {
          this.auditRunning = false;
        });
      tasks.push(audit);
    }
    this.background = Promise.all(tasks).then(() => undefined);
  }

  /**
   * SCANNING: waits for the background work within the sub-budget, runs the header rules,
   * reports deterministic candidates, then verifies the others while calls and time are left.
   * Rejects only when the run was stopped (deadline, cancel); `finish` then reports the rest.
   */
  async scan(input: ScanInput): Promise<void> {
    if (!this.active || this.outcome !== null) return;
    this.scanned = true;
    if (!this.started) this.startBackground(null);
    const phaseStart = performance.now();
    const phaseMs = Math.max(1, input.phaseMs);
    const budget = AbortSignal.timeout(phaseMs);
    const scanSignal = AbortSignal.any([this.host.work, budget]);

    // Header rules over what was crawled (nothing to wait for).
    if (!input.appStarted) {
      this.headers = { status: 'not_run', reason: 'app_not_started' };
    } else {
      try {
        const result = (this.host.scanHeaders ?? scanSecurityHeaders)(input.pages);
        this.headers = { status: result.status };
        this.headerPagesChecked = result.pagesChecked;
        this.collect(result.candidates);
      } catch (error) {
        this.headers = { status: 'incomplete' };
        this.host.log('warn', `the response-header rules failed: ${message(error)}`);
      }
    }

    // The background work, within the sub-budget; then it is stopped and gets a short grace.
    if (this.background !== null) {
      await settleWithin(this.background, scanSignal);
      this.host.work.throwIfAborted();
      if (this.sastRunning || this.auditRunning) {
        this.host.log(
          'warn',
          `the scanner did not finish within its ${String(Math.round(phaseMs / 1000))} s budget; stopping the SAST walk and the audit`,
        );
        this.controller.abort(new Error('scan budget exhausted'));
        await settleWithin(
          this.background,
          AbortSignal.any([this.host.work, AbortSignal.timeout(SCANNER_ABORT_GRACE_MS)]),
        );
        this.host.work.throwIfAborted();
      }
    }
    const pending = this.prepareCandidates();

    // Deterministic candidates first, so a stop during verification still has them reported.
    for (const item of pending) {
      if (item.candidate.verification === 'deterministic') this.reportItem(item);
    }

    await this.verifyAll(pending, scanSignal, phaseMs, phaseStart);
    this.host.work.throwIfAborted();
    for (const item of pending) this.reportItem(item);
    this.outcome = this.overall();
    this.logSummary();
  }

  /**
   * The run is ending. When SCANNING did not complete (deadline, cancel, failure), whatever was
   * computed is still reported and the scanner is `incomplete`. Never rejects.
   */
  finish(reason: 'deadline' | 'cancelled' | null): void {
    if (!this.active || this.outcome !== null) return;
    this.controller.abort(new Error('run ended'));
    const pending = this.prepareCandidates();
    for (const item of pending) this.reportItem(item);
    if (pending.length > 0) this.scanned = true;
    this.outcome = reason === null ? { status: 'incomplete' } : { status: 'incomplete', reason };
  }

  /** Stops the background work (teardown). */
  close(): void {
    this.controller.abort(new Error('run ended'));
  }

  /** The scanner part of the summary; `incomplete` until SCANNING ended. */
  summary(): ScannerSummary {
    if (!this.host.enabled) return quickSummary();
    const outcome = this.outcome ?? { status: 'incomplete' as const };
    return {
      ...outcome,
      sast: this.sastSummary(),
      headers: { ...this.headers },
      verification: { ...this.counts },
      audit: this.auditSummary(),
    };
  }

  // ---------------------------------------------------------------- parts

  private sastSummary(): SastSummary {
    if (this.candidates.limitHit && this.paths === null && this.started) {
      return { status: 'incomplete', filesScanned: 0, filesSkipped: 0 };
    }
    if (this.paths === null && this.started) {
      return { status: 'not_run', reason: 'no_project_folder', filesScanned: 0, filesSkipped: 0 };
    }
    const result = this.sastResult;
    if (result === null) {
      const reason = this.outcome?.reason;
      return {
        status: 'incomplete',
        ...(reason === undefined || this.sastFailed ? {} : { reason }),
        filesScanned: 0,
        filesSkipped: 0,
      };
    }
    return {
      status:
        this.candidates.limitHit || this.secretsCapped() || result.filesScanned === 0
          ? 'incomplete'
          : result.status,
      filesScanned: result.filesScanned,
      filesSkipped: result.filesSkipped,
      ...(result.limitHit === undefined ? {} : { limitHit: result.limitHit }),
    };
  }

  private auditSummary(): AuditSummary {
    if (this.paths === null && this.started) {
      return { status: 'not_run', reason: 'no_project_folder' };
    }
    if (this.host.stage?.audit === undefined) return { status: 'not_run', reason: 'no_consent' };
    if (this.auditError !== null) {
      return { status: 'failed', message: clip(this.auditError, MAX_OBSERVATION_CHARS) };
    }
    const outcome = this.auditOutcome;
    if (outcome === null) {
      // Still running when SCANNING ended (its budget) or the run stopped.
      const reason = this.outcome?.reason;
      return {
        status: 'not_run',
        reason: reason === 'deadline' || reason === 'cancelled' ? reason : 'timeout',
      };
    }
    const redact = (text: string): string => this.host.redactor().redact(text);
    const common = {
      ...(outcome.packageManager === undefined ? {} : { packageManager: outcome.packageManager }),
      ...(outcome.registryOrigin === undefined
        ? {}
        : { registryOrigin: redact(outcome.registryOrigin) }),
    };
    switch (outcome.status) {
      case 'completed':
        return { status: 'completed', ...common, advisories: outcome.advisories.length };
      case 'not_run':
        return { status: 'not_run', reason: outcome.reason, ...common };
      case 'failed':
        return {
          status: 'failed',
          ...common,
          ...(outcome.message === undefined
            ? {}
            : { message: clip(redact(outcome.message), MAX_OBSERVATION_CHARS) }),
        };
    }
  }

  /** `completed` only when every part that could run completed. */
  private overall(): { status: ScannerStatus; reason?: ScannerNotRunReason } {
    const sast = this.sastSummary();
    const headers = this.headers;
    if (sast.status === 'incomplete' || headers.status === 'incomplete') {
      return { status: 'incomplete' };
    }
    if (sast.status === 'not_run' && headers.status === 'not_run') {
      const reason = sast.reason ?? headers.reason;
      return reason === undefined ? { status: 'incomplete' } : { status: 'not_run', reason };
    }
    if (sast.status === 'not_run' && this.headerPagesChecked === 0) {
      return { status: 'incomplete' };
    }
    return { status: 'completed' };
  }

  // ---------------------------------------------------------------- candidates

  private collect(candidates: readonly ScanCandidate[]): void {
    for (const candidate of candidates) this.candidates.add(candidate);
  }

  /** Freezes the bounded candidate set before the first finding is reported. */
  private prepareCandidates(): Pending[] {
    if (this.pending !== null) return this.pending;
    const sast = this.sastResult;
    if (sast !== null) this.collect(sast.candidates);
    const audit = this.auditOutcome;
    if (audit !== null) this.collect(audit.candidates);
    if (
      this.candidates.limitHit ||
      (sast !== null && 'candidateLimitHit' in sast && sast.candidateLimitHit === true)
    ) {
      this.host.log(
        'warn',
        `scanner candidate limit (${String(MAX_SCAN_CANDIDATES)}) reached; SAST is incomplete`,
      );
    }
    if (this.secretsCapped()) {
      this.host.log('warn', 'scanner secret registration limit reached; SAST is incomplete');
    }
    this.pending = Array.from(this.candidates.values(), (candidate) => ({
      candidate,
      outcome: null,
      reported: false,
    }));
    return this.pending;
  }

  private secretsCapped(): boolean {
    const sast = this.sastResult;
    return (
      this.secretLimitHit ||
      (sast !== null && 'secretLimitHit' in sast && sast.secretLimitHit === true)
    );
  }

  /**
   * Verifies the low-confidence candidates, most severe and most confident first (SPEC §3.2): each
   * call needs a model and a call left (none is reserved for it); it stops when either runs out
   * or the sub-budget ends. Whatever is not settled stays `unverified`.
   */
  private async verifyAll(
    pending: readonly Pending[],
    signal: AbortSignal,
    phaseMs: number,
    phaseStart: number,
  ): Promise<void> {
    const metadataOnly = this.secretsCapped();
    const queue = pending
      .filter(
        ({ candidate }) =>
          candidate.verification === 'unverified' &&
          (!metadataOnly || isSecretCandidate(candidate)),
      )
      .sort(
        (a, b) =>
          SEVERITY_RANK[b.candidate.severity] - SEVERITY_RANK[a.candidate.severity] ||
          b.candidate.confidence - a.candidate.confidence,
      );
    const paths = this.paths;
    if (queue.length === 0 || paths === null) return;
    const buildContext = (candidate: PlainScanCandidate): Promise<VerifyContext> =>
      this.host.verifyContext === undefined
        ? buildVerifyContext(paths, this.host.redactor(), candidate)
        : this.host.verifyContext(paths, this.host.redactor(), candidate);
    // Read through a call: the signal changes while the loop awaits.
    const stopped = (): boolean => signal.aborted;
    for (const item of queue) {
      if (stopped()) return;
      if ((await this.host.availability()) !== 'ready') return;
      let request: VerifyFindingInput;
      try {
        const candidate = item.candidate;
        request = isSecretCandidate(candidate)
          ? { kind: 'secret', candidate }
          : {
              kind: 'code',
              candidate,
              context: await buildContext(candidate),
            };
      } catch (error) {
        if (stopped()) return;
        this.host.log(
          'warn',
          `no verification context for ${item.candidate.ruleId} in ${item.candidate.target}: ${message(error)}`,
        );
        continue;
      }
      if (stopped()) return;
      const outcome = await this.host.verify({ ...request, signal, phaseMs, phaseStart });
      if (outcome === null) return;
      item.outcome = outcome;
      if (outcome.verdict === null && outcome.failure?.kind === 'budget') return;
      if (this.host.work.aborted) return;
      // Reported as soon as it is settled, so a stop later keeps this verdict.
      this.reportItem(item);
    }
  }

  private reportItem(item: Pending): void {
    const { candidate } = item;
    if (item.reported) return;
    item.reported = true;
    const outcome = item.outcome;
    const verification =
      candidate.verification === 'deterministic'
        ? 'deterministic'
        : (outcome?.verification ?? 'unverified');
    if (candidate.verification === 'unverified') {
      if (verification === 'llm_confirmed') this.counts.confirmed += 1;
      else if (verification === 'llm_rejected') this.counts.rejected += 1;
      else this.counts.unverified += 1;
    }
    const confidence =
      candidate.verification === 'deterministic'
        ? candidate.confidence
        : (outcome?.confidence ?? candidate.confidence);
    const finding = this.toFinding(candidate, verification, confidence, outcome);
    const first = candidate.locations[0];
    const location =
      first === undefined
        ? (finding.target ?? candidate.target)
        : `${first.path}:${String(first.line)}:${String(first.column)}`;
    this.host.report(finding, location);
  }

  private toFinding(
    candidate: ScanCandidate,
    verification: NonNullable<Finding['verification']>,
    confidence: number,
    outcome: VerifyOutcome | null,
  ): Finding {
    const redact = (text: string): string => this.host.redactor().redact(text);
    const target = this.structuralTarget(candidate);
    const observations = candidate.observations
      .map((observation) => this.observation(observation))
      .filter((observation) => observation.evidenceIds.length > 0);
    const rationale = outcome?.rationale ?? null;
    const verdict = outcome?.verdict ?? null;
    if (rationale !== null && verdict !== null) {
      const first = candidate.locations[0];
      const evidenceIds =
        observations[0]?.evidenceIds ??
        (first === undefined ? [] : [`source:${first.path}:${String(first.line)}`]);
      if (evidenceIds.length > 0) {
        observations.push({
          text: clip(redact(`Verifier (${verdict}): ${rationale}`), MAX_OBSERVATION_CHARS),
          evidenceIds: [...evidenceIds],
        });
      }
    }
    return {
      id: randomUUID(),
      runId: this.host.runId,
      resultId: null,
      pageId: null,
      source: 'scanner',
      severity: candidate.severity,
      confidence: Math.min(1, Math.max(0, confidence)),
      category: 'security',
      title: redact(candidate.title),
      observations,
      hypothesis: redact(candidate.hypothesis),
      recommendation: redact(candidate.recommendation),
      reproductionSteps: reproduction(candidate, target),
      patchDiff: null,
      patchStatus: 'none',
      files: candidate.locations.map(
        (location) => `${location.path}:${String(location.line)}:${String(location.column)}`,
      ),
      critic: {},
      groupKey: `scanner:${candidate.ruleId}:${target}`,
      ruleId: candidate.ruleId,
      target,
      verification,
    };
  }

  /**
   * The finding's structural key (SPEC §6) with every secret masked by a keyed token, so distinct
   * targets stay distinct for deduplication and scoring (see security/structural-key.ts).
   */
  private structuralTarget(candidate: ScanCandidate): string {
    const redactor = this.host.redactor();
    const target = candidate.target;
    if (candidate.kind === 'headers') {
      const url = structuralUrl(target, redactor);
      if (url !== null) return url;
    }
    return maskStructuralPath(target, candidate.kind === 'audit' ? /([/#])/ : /(\/)/, redactor);
  }

  /** Redacts an observation and points `url:` ids at the stored page when there is one. */
  private observation(observation: ScanObservation): { text: string; evidenceIds: string[] } {
    const evidenceIds = observation.evidenceIds.slice(0, MAX_EVIDENCE_IDS).map((id) => {
      if (!id.startsWith('url:')) return id;
      const pageId = this.host.pageIdFor?.(id.slice('url:'.length));
      return pageId === undefined ? id : `page:${pageId}`;
    });
    return {
      text: clip(this.host.redactor().redact(observation.text), MAX_OBSERVATION_CHARS),
      evidenceIds: [...new Set(evidenceIds)],
    };
  }

  private logSummary(): void {
    const sast = this.sastSummary();
    const parts = [
      sast.status === 'not_run'
        ? `SAST not run (${sast.reason ?? 'unknown'})`
        : `SAST ${sast.status}: ${String(sast.filesScanned)} file(s) scanned, ${String(sast.filesSkipped)} skipped${sast.limitHit === undefined ? '' : ` (${sast.limitHit} limit reached)`}`,
      this.headers.status === 'not_run'
        ? `header rules not run (${this.headers.reason ?? 'unknown'})`
        : `header rules ${this.headers.status}`,
      `verification: ${String(this.counts.confirmed)} confirmed, ${String(this.counts.rejected)} rejected, ${String(this.counts.unverified)} unverified`,
    ];
    this.host.log('info', `scanner ${this.outcome?.status ?? 'incomplete'}: ${parts.join('; ')}`);
  }
}

function reproduction(candidate: ScanCandidate, target: string): string[] {
  const first = candidate.locations[0];
  if (candidate.kind === 'headers') {
    return [`Request ${target} and inspect the response headers of the document`];
  }
  if (candidate.kind === 'audit') {
    return [`Run the package manager's audit for ${target}`];
  }
  return first === undefined
    ? [`Open ${target}`]
    : [`Open ${first.path} at line ${String(first.line)}`];
}
