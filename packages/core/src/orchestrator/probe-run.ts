// The probe part of one Deep run (SPEC §4.6, §4.7, §9.7). Once the OriginSet is final it decides
// every origin (managed, pre-authorised, asked, refused) and asks the front end about attached or
// reused loopback origins while the tests keep running. PROBING (after SCANNING) withdraws the
// questions still open after a short grace, builds the probe scope from the in-scope origins,
// runs the probes within the probe sub-budget and reports every candidate as a finding (category
// `security`, source `probe`). A deadline or cancel during PROBING keeps what was reported and
// marks the probes `incomplete`. Authorisations are never stored.

import { randomUUID } from 'node:crypto';
import {
  canonicalProbeOrigin,
  type Finding,
  type LogLevel,
  type ProbeAuthorisationRequest,
  type ProbeNotRunReason,
  type ProbeOriginStatus,
  type ProbeResultSummary,
  type ProbeSummary,
  type RunMode,
  type ScannerStatus,
} from '@verdict/shared';
import type { TestCredentialSource } from '../auth/credentials.js';
import type { LoginSpec } from '../auth/bootstrap.js';
import { createProbeBudget, type ControlledProbeBudget } from '../probes/budget.js';
import { buildProbeAuthorisationRequest, PROBE_LIMITS, redactProbeText } from '../probes/limits.js';
import { isProbeLoopbackHost } from '../probes/scope.js';
import type {
  AuthoriseProbes,
  ProbeCandidate,
  ProbeClients,
  ProbeExchange,
  ProbeObservation,
  ProbeRunResult,
  ProbeStage,
  ProbeStopReason,
  ProbeSurface,
} from '../probes/types.js';
import type { Redactor } from '../security/redactor.js';
import type { BrowserPool } from './browser-stage.js';

/**
 * Builds the PROBING stage of one Deep run over the run's browser pool (null: the browser probes
 * do not run). Called once, when PROBING starts, while the pool is still open.
 */
export type ProbeStageFactory = (run: { readonly pool: BrowserPool | null }) => ProbeStage;

/** A probe finding before its evidence exists: observations cite exchanges by index. */
export interface ProbeFindingDraft {
  /** The finding without observations (category `security`, source `probe`). */
  readonly finding: Omit<Finding, 'observations'>;
  /** Observations citing indexes into the exchanges passed with the draft. */
  readonly observations: readonly ProbeObservation[];
  /** The location shown for it (its structural target). */
  readonly location: string;
}

/** What the run gives the probe part. */
export interface ProbeRunHost {
  readonly runId: string;
  readonly mode: RunMode;
  /** The mode probes (`BUDGETS[mode].securityProbes`); false: `not_run` with `mode`. */
  readonly enabled: boolean;
  /** Absent: nothing is probed (tests without a stage). */
  readonly stage: ProbeStageFactory | undefined;
  /** The run's work signal: global deadline and cancel. */
  readonly work: AbortSignal;
  /** Origins authorised before the run (`RunOptions.probeOrigins`, normalised, loopback). */
  readonly preAuthorised: readonly string[];
  /** Asks about one attached or reused origin; absent: such origins are not probed. */
  readonly authorise?: AuthoriseProbes;
  /** The current run redactor. */
  redactor(): Redactor;
  /** Milliseconds left before the run's deadline. */
  remainingMs(): number;
  /** A log line; with `probeAuthorisation` it carries the question a front end answers. */
  log(level: LogLevel, text: string, probeAuthorisation?: ProbeAuthorisationRequest): void;
  /**
   * Persists each exchange as `http_response` evidence owned by the finding, rewrites the
   * observations to those evidence ids, then persists and emits the finding. Returns the evidence
   * ids in exchange order.
   */
  report(draft: ProbeFindingDraft, exchanges: readonly ProbeExchange[]): readonly string[];
  /** Creates the probe budget; default `createProbeBudget`. */
  createBudget?(input: { readonly timeMs: number; readonly signal: AbortSignal }): ProbeBudgetLike;
}

/** The budget the probe part owns: the run's `ProbeBudget` plus releasing its timer. */
export type ProbeBudgetLike = Pick<
  ControlledProbeBudget,
  'used' | 'usedBy' | 'remaining' | 'debit' | 'remainingMs' | 'signal' | 'dispose'
>;

/** The run's origins once the OriginSet is final, by how each was reached. */
export interface ProbeOriginsInput {
  /** The final OriginSet, normalised. */
  readonly runOrigins: readonly string[];
  /** Started by this run from a trusted workspace and `up`. */
  readonly managed: readonly string[];
  /** The attach URL's origin. */
  readonly attached: readonly string[];
  /** Services found already running and reused. */
  readonly reused: readonly string[];
  /** Host name -> verified address (SPEC §4.6). */
  readonly hostPins: Readonly<Record<string, string>>;
  /** Estimated milliseconds until PROBING starts (sent as `answerByMs`). */
  readonly answerByMs?: number;
}

/** What PROBING needs. */
export interface ProbePhaseInput {
  readonly surface: ProbeSurface;
  readonly appStarted: boolean;
  /** The PROBING sub-budget, already capped by the time left. */
  readonly phaseMs: number;
  readonly loginSpec: LoginSpec | null;
  readonly credentials: TestCredentialSource | null;
  /** The run's browser pool, still open; null: the browser probes do not run. */
  readonly pool: BrowserPool | null;
}

/** A probe origin a run or a front end passed that is not a loopback origin. */
export class ProbeOriginError extends Error {
  override readonly name = 'ProbeOriginError';
}

/** Scheme, host and optional port; nothing else (no credentials, path, query or fragment). */
const ORIGIN_SHAPE = /^https?:\/\/[^/?#\\@\s]+\/?$/i;

/**
 * The canonical form (`new URL(value).origin`) of a probe origin given by a front end
 * (`probeOrigins`, an answer). Throws `ProbeOriginError` unless it is an http(s) origin without
 * credentials, path, query or fragment whose host is a loopback literal (127.0.0.0/8, [::1]) or
 * `localhost`: other names cannot be verified before the run, and bind-all addresses are refused.
 */
export function normaliseProbeOrigin(input: string): string {
  if (!ORIGIN_SHAPE.test(input)) {
    throw new ProbeOriginError(
      'a probe origin is a scheme, host and port only (no credentials, path, query or fragment)',
    );
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ProbeOriginError('a probe origin must be a valid http(s) origin');
  }
  const origin = canonicalProbeOrigin(url.origin);
  if (origin === null || url.username !== '' || url.password !== '') {
    throw new ProbeOriginError('a probe origin must be a valid http(s) origin');
  }
  if (!isProbeLoopbackHost(url.hostname, {})) {
    throw new ProbeOriginError(
      `${origin} is not a loopback origin; security probes never run against other hosts`,
    );
  }
  return origin;
}

/** The canonical form of an origin the run produced, or null. */
function canonical(origin: string): string | null {
  return canonicalProbeOrigin(origin);
}

/** How long a cut-short probe stage gets to return what it reported. */
const STOP_GRACE_MS = 2_000;

const ELIGIBLE: ReadonlySet<ProbeOriginStatus> = new Set(['managed', 'pre_authorised', 'answered']);

interface PhaseResult {
  status: ScannerStatus;
  reason?: ProbeNotRunReason;
  probes: ProbeResultSummary[];
  requests: number;
}

export class ProbeRun {
  readonly host: ProbeRunHost;
  /** Every origin's decision, canonical, in the order decided. */
  private readonly decisions = new Map<string, ProbeOriginStatus>();
  /** Open questions: aborting one withdraws it. */
  private readonly questions = new Map<string, AbortController>();
  private input: ProbeOriginsInput | null = null;
  private result: PhaseResult | null = null;
  /** Wakes the PROBING grace wait when an answer arrives. */
  private wake: (() => void) | undefined;

  constructor(host: ProbeRunHost) {
    this.host = host;
  }

  /** The mode probes and a stage is present: the run has a PROBING phase. */
  get active(): boolean {
    return this.host.enabled && this.host.stage !== undefined;
  }

  /** Records each origin's decision and asks about attached or reused loopback origins. */
  originsFinal(input: ProbeOriginsInput): void {
    if (!this.active || this.input !== null) return;
    this.input = input;
    const managed = canonicalSet(input.managed);
    const attached = canonicalSet(input.attached);
    const reused = canonicalSet(input.reused);
    const preAuthorised = canonicalSet(this.host.preAuthorised);
    for (const raw of input.runOrigins) {
      const origin = canonical(raw);
      if (origin === null || this.decisions.has(origin)) continue;
      if (!isProbeLoopbackHost(new URL(origin).hostname, input.hostPins)) {
        this.decisions.set(origin, 'non_loopback');
      } else if (managed.has(origin)) {
        this.decisions.set(origin, 'managed');
      } else if (preAuthorised.has(origin)) {
        this.decisions.set(origin, 'pre_authorised');
      } else if (attached.has(origin) || reused.has(origin)) {
        this.ask(origin, attached.has(origin) ? 'attached' : 'reused', input.answerByMs);
      } else {
        // In the run but neither started by it nor attached or reused: never asked.
        this.decisions.set(origin, 'not_answered');
      }
    }
    for (const origin of preAuthorised) {
      if (!this.decisions.has(origin)) this.decisions.set(origin, 'not_in_origin_set');
    }
  }

  /** Asks the front end once; the tests keep running meanwhile. */
  private ask(origin: string, kind: 'attached' | 'reused', answerByMs: number | undefined): void {
    // Until an answer arrives, the origin is unanswered.
    this.decisions.set(origin, 'not_answered');
    const authorise = this.host.authorise;
    if (authorise === undefined) {
      this.host.log(
        'info',
        `security probes will not run against ${origin}: it was not authorised for this run`,
      );
      return;
    }
    const request = buildProbeAuthorisationRequest({
      origin,
      kind,
      ...(answerByMs === undefined ? {} : { answerByMs: Math.max(0, Math.round(answerByMs)) }),
    });
    const controller = new AbortController();
    this.questions.set(origin, controller);
    const signal = AbortSignal.any([this.host.work, controller.signal]);
    // The question is registered before the event that shows it goes out.
    const asked = authorise(request, this.host.remainingMs(), {
      runId: this.host.runId,
      signal,
    }).then(
      (answer: unknown) => answer === true,
      () => false,
    );
    this.host.log(
      'info',
      `security probes against ${origin} need authorisation for this run`,
      request,
    );
    void asked.then((authorised) => {
      // A withdrawn question keeps `not_answered`; a late answer changes nothing.
      if (this.questions.get(origin) !== controller) return;
      this.questions.delete(origin);
      this.decisions.set(origin, authorised ? 'answered' : 'declined');
      this.wake?.();
    });
  }

  /** Withdraws every open question; the origins stay `not_answered`. */
  private withdraw(log: boolean): void {
    for (const [origin, controller] of [...this.questions]) {
      this.questions.delete(origin);
      controller.abort();
      if (log) {
        this.host.log(
          'info',
          `the probe authorisation for ${origin} was withdrawn: no answer before PROBING`,
        );
      }
    }
  }

  /** Waits up to the grace for open questions, ending early when all are answered. */
  private async awaitAnswers(): Promise<void> {
    if (this.questions.size === 0) return;
    const work = this.host.work;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        resolve();
      };
      this.wake = () => {
        if (this.questions.size === 0) resolve();
      };
      timer = setTimeout(done, PROBE_LIMITS.answerGraceMs);
      onAbort = done;
      if (work.aborted) resolve();
      else work.addEventListener('abort', onAbort, { once: true });
    });
    clearTimeout(timer);
    if (onAbort !== undefined) work.removeEventListener('abort', onAbort);
    this.wake = undefined;
  }

  /** Runs PROBING; resolves when the probes ended (completed, stopped or not run). */
  async probe(input: ProbePhaseInput): Promise<void> {
    const factory = this.host.stage;
    if (!this.active || factory === undefined || this.result !== null) return;
    if (!input.appStarted || this.input === null) {
      this.withdraw(false);
      this.notRun('app_not_started');
      return;
    }
    await this.awaitAnswers();
    this.withdraw(true);
    if (this.host.work.aborted) return;
    const origins = this.input;
    const eligible = [...this.decisions].filter(([, status]) => ELIGIBLE.has(status));
    if (eligible.length === 0) {
      this.notRun(this.refusalReason());
      return;
    }
    const stage = factory({ pool: input.pool });
    const authorisedOrigins = new Map<string, 'pre_authorised' | 'answered'>();
    const refusedOrigins = new Map<string, 'declined' | 'not_answered'>();
    for (const [origin, status] of this.decisions) {
      if (status === 'pre_authorised' || status === 'answered') {
        authorisedOrigins.set(origin, status);
      }
      if (status === 'declined' || status === 'not_answered') refusedOrigins.set(origin, status);
    }
    const scope = stage.createScope({
      runOrigins: [...this.decisions.keys()].filter(
        (origin) => this.decisions.get(origin) !== 'not_in_origin_set',
      ),
      managedOrigins: eligible.flatMap(([origin, status]) => (status === 'managed' ? origin : [])),
      authorisedOrigins,
      refusedOrigins,
      hostPins: origins.hostPins,
    });
    // The scope is the authority: an origin it refused is reported with its refusal.
    for (const decision of scope.decisions) {
      const origin = canonical(decision.origin);
      if (origin === null) continue;
      const mine = this.decisions.get(origin);
      if (mine === undefined || (ELIGIBLE.has(mine) && !ELIGIBLE.has(decision.status))) {
        this.decisions.set(origin, decision.status);
      }
    }
    const inScope = new Set(scope.origins.flatMap((origin) => canonical(origin) ?? []));
    for (const [origin, status] of this.decisions) {
      // Eligible here but not kept by the scope: never probed.
      if (ELIGIBLE.has(status) && !inScope.has(origin)) this.decisions.set(origin, 'not_answered');
    }
    if (scope.origins.length === 0) {
      this.notRun(this.refusalReason());
      return;
    }
    const redactor = this.host.redactor();
    const signal = this.host.work;
    const budget =
      this.host.createBudget?.({ timeMs: input.phaseMs, signal }) ??
      createProbeBudget({ timeMs: input.phaseMs, signal });
    const surface = scopeSurface(input.surface, (url) => scope.has(url), [...scope.origins]);
    let clients: ProbeClients | undefined;
    let outcome: ProbeRunResult | null = null;
    try {
      clients = stage.createClients({
        scope,
        budget,
        redactor,
        surface,
        loginSpec: input.loginSpec,
        credentials: input.credentials,
      });
      outcome = await settleWithin(
        stage.run({
          runId: this.host.runId,
          surface,
          scope,
          clients,
          budget,
          redactor,
          log: (level, text) => {
            this.host.log(level, text);
          },
        }),
        signal,
        STOP_GRACE_MS,
      );
    } catch (error) {
      if (!signal.aborted) {
        this.host.log(
          'warn',
          redactProbeText(
            `security probes failed: ${error instanceof Error ? error.message : String(error)}`,
            redactor,
          ),
        );
      }
    } finally {
      await clients?.close().catch(() => undefined);
      budget.dispose();
    }
    if (outcome === null) {
      // Nothing came back: what was charged is still reported, as incomplete.
      this.result = {
        status: 'incomplete',
        probes: [],
        requests: Math.min(budget.used, PROBE_LIMITS.maxRequests),
      };
      return;
    }
    this.reportOutcome(outcome);
  }

  /** Turns every candidate into a finding and records the probe results. */
  private reportOutcome(outcome: ProbeRunResult): void {
    const probes: ProbeResultSummary[] = [];
    for (const probe of outcome.probes) {
      let findings = 0;
      for (const candidate of probe.candidates) {
        try {
          this.reportCandidate(candidate);
          findings += 1;
        } catch (error) {
          this.host.log(
            'warn',
            `a ${probe.id} finding could not be reported: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const reason = 'reason' in probe ? probe.reason : undefined;
      probes.push({
        id: probe.id,
        status: probe.status,
        ...(reason === undefined ? {} : { reason }),
        requests: probe.requests,
        findings: probe.status === 'not_run' ? 0 : findings,
      });
    }
    const incomplete = outcome.status === 'incomplete' || probes.some(isIncomplete);
    this.result = {
      status: incomplete ? 'incomplete' : 'completed',
      ...(outcome.status === 'incomplete' ? { reason: outcome.reason } : {}),
      probes,
      requests: Math.max(
        outcome.requests,
        probes.reduce((sum, probe) => sum + probe.requests, 0),
      ),
    };
    const total = probes.reduce((sum, probe) => sum + probe.findings, 0);
    this.host.log(
      'info',
      `security probes ${this.result.status}: ${String(this.result.requests)} request(s), ${String(total)} finding(s)`,
    );
  }

  private reportCandidate(candidate: ProbeCandidate): void {
    const redactor = this.host.redactor();
    const redact = (text: string): string => redactor.redact(text);
    const target = redact(candidate.target);
    const finding: Omit<Finding, 'observations'> = {
      id: randomUUID(),
      runId: this.host.runId,
      resultId: null,
      pageId: null,
      source: 'probe',
      severity: candidate.severity,
      confidence: Math.min(1, Math.max(0, candidate.confidence)),
      category: 'security',
      title: redact(candidate.title),
      hypothesis: redact(candidate.hypothesis),
      recommendation: redact(candidate.recommendation),
      reproductionSteps: candidate.exchanges.map(
        (exchange) => `${exchange.method} ${redact(exchange.url)}`,
      ),
      patchDiff: null,
      patchStatus: 'none',
      files: [],
      critic: {},
      groupKey: `probe:${candidate.ruleId}:${target}`,
      ruleId: candidate.ruleId,
      target,
      verification: candidate.verification,
    };
    const exchanges = candidate.exchanges.slice(0, PROBE_LIMITS.maxExchangesPerFinding);
    const observations = candidate.observations.map((observation) => ({
      text: observation.text,
      exchanges: observation.exchanges.filter((index) => index < exchanges.length),
    }));
    this.host.report({ finding, observations, location: target }, exchanges);
  }

  private notRun(reason: ProbeNotRunReason): void {
    this.result = { status: 'not_run', reason, probes: [], requests: 0 };
    if (reason === 'not_authorised' || reason === 'non_loopback') {
      this.host.log(
        'info',
        reason === 'non_loopback'
          ? 'security probes did not run: the app is not on a loopback origin'
          : 'security probes did not run: no origin of the run was started by it or authorised for probes',
      );
    }
  }

  /** Why no origin is in scope: every origin is non-loopback, or none was authorised. */
  private refusalReason(): 'non_loopback' | 'not_authorised' {
    const run = [...this.decisions.values()].filter((status) => status !== 'not_in_origin_set');
    return run.length > 0 && run.every((status) => status === 'non_loopback')
      ? 'non_loopback'
      : 'not_authorised';
  }

  /** The probe summary for `ScannerSummary.probes`; `not_run` with a reason when none ran. */
  summary(): ProbeSummary {
    const origins = [...this.decisions].map(([origin, status]) => ({ origin, status }));
    if (!this.host.enabled) {
      return { status: 'not_run', reason: 'mode', origins: [], probes: [], requests: 0 };
    }
    const result = this.result ?? {
      status: 'not_run' as const,
      reason: 'cancelled' as const,
      probes: [],
      requests: 0,
    };
    return {
      status: result.status,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      origins,
      probes: result.probes.map((probe) => ({ ...probe })),
      requests: result.requests,
    };
  }

  /**
   * Settles every open authorisation question as declined (withdrawn); call when the run ends.
   * A run that stopped before or during PROBING reports the probes stopped by `reason`.
   */
  finish(reason: ProbeStopReason | null = null): void {
    this.withdraw(false);
    if (!this.active) return;
    if (this.result === null) {
      if (reason !== null) this.notRun(reason);
      return;
    }
    // The run's own stop names why the probes are incomplete.
    if (reason !== null && this.result.status === 'incomplete') this.result.reason = reason;
  }
}

function canonicalSet(origins: readonly string[]): Set<string> {
  return new Set(origins.flatMap((origin) => canonical(origin) ?? []));
}

function isIncomplete(probe: ProbeResultSummary): boolean {
  return probe.status === 'incomplete';
}

/** The surface limited to the in-scope origins. */
function scopeSurface(
  surface: ProbeSurface,
  has: (url: string) => boolean,
  origins: readonly string[],
): ProbeSurface {
  const safeHas = (url: string): boolean => {
    try {
      return has(url);
    } catch {
      return false;
    }
  };
  return {
    ...surface,
    origins,
    pages: surface.pages.filter((page) => safeHas(page.url)),
    forms: surface.forms.filter((form) => safeHas(form.pageUrl)),
    queryLinks: surface.queryLinks.filter((link) => safeHas(link.url)),
    sessionLinks: surface.sessionLinks.filter((link) => safeHas(link.url)),
  };
}

/**
 * Resolves with the stage's result; once `signal` aborts, waits at most `graceMs` more for it to
 * return what it reported, then resolves null. Rejects when the stage throws.
 */
function settleWithin<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  graceMs: number,
): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      timer = setTimeout(() => {
        resolve(null);
      }, graceMs);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
