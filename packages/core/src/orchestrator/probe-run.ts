// The probe part of one Deep run (SPEC §4.6, §4.7, §9.7). Once the OriginSet is final it decides
// every origin (managed, pre-authorised, asked, refused) and asks the front end about attached or
// reused loopback origins while the tests keep running. PROBING (after SCANNING) withdraws the
// questions still open after a short grace, builds the probe scope from the in-scope origins,
// runs the probes within the probe sub-budget and reports every candidate as a finding (category
// `security`, source `probe`). A deadline or cancel during PROBING keeps what was reported and
// marks the probes `incomplete`. Authorisations are never stored.

import { isIP } from 'node:net';
import { setImmediate as nextTurn } from 'node:timers/promises';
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
import {
  buildProbeAuthorisationRequest,
  createProbeBudget,
  isProbeLoopbackHost,
  PROBE_CAPS,
  PROBE_LIMITS,
  PROBE_ORDER,
  probeFinding,
  redactProbeText,
  type ControlledProbeBudget,
} from '../probes/index.js';
import type {
  AuthoriseProbes,
  ProbeCandidate,
  ProbeClients,
  ProbeExchange,
  ProbeObservation,
  ProbeOutcome,
  ProbeRunResult,
  ProbeStage,
  ProbeStopReason,
  ProbeSurface,
} from '../probes/types.js';
import { isLoopbackAddress } from '../network/safe-http-client.js';
import type { Redactor } from '../security/redactor.js';
import type { BrowserPool } from './browser-stage.js';
import type { HostPin } from './run-helpers.js';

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
  /**
   * Origins declined before the run (`RunOptions.probeDeclined`, normalised, loopback): recorded
   * `declined` without asking. Declining wins over being managed or pre-authorised.
   */
  readonly preDeclined?: readonly string[];
  /**
   * When present, the only origins that may be probed, managed ones included
   * (`RunOptions.probeOnly`, normalised): any other origin is never asked about or probed.
   */
  readonly only?: readonly string[];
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
  /**
   * Resolves the host name of in-scope probe origins once, when the decisions are frozen (SPEC
   * §9.7): every address must be loopback, and the one that accepts connections on `ports` is
   * pinned. Every probe HTTP and browser hop then connects to that address for the rest of the
   * phase, so a process that binds another address of the name later receives nothing. A name
   * that is refused or does not resolve is not probed. Absent: names are not pinned (tests).
   */
  readonly pinHost?: (hostname: string, ports: readonly number[]) => Promise<HostPin>;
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
  /**
   * Managed origins whose dev-server proxy forwards to a non-loopback upstream: probed only when
   * authorised for this run, like an attached app (probes would reach the upstream).
   */
  readonly proxied?: readonly { readonly origin: string; readonly upstreams: readonly string[] }[];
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
 * credentials, path, query or fragment whose host is a loopback literal (127.0.0.0/8, [::1]),
 * `localhost` or a `*.localhost` name (loopback only when the run pins it; otherwise the run
 * records it `non_loopback`). Other names cannot be verified, and bind-all addresses are refused.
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
  // A `*.localhost` name is loopback only once the run pinned it to a verified loopback address:
  // its pre-authorisation is resolved against the run's pins, and an answer can only match a
  // question the run asked for a pinned name. One trailing dot is ignored for eligibility (as in
  // the probe scope); the canonical origin keeps it for matching.
  const host = url.hostname.toLowerCase();
  if (!isProbeLoopbackHost(host, {}) && !host.replace(/\.$/, '').endsWith('.localhost')) {
    throw new ProbeOriginError(
      `${origin} is not a loopback origin; security probes never run against other hosts`,
    );
  }
  return origin;
}

/** A host name as pins are keyed: lower case, no brackets, no trailing dot. */
function bareHost(hostname: string): string {
  const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  return host.toLowerCase().replace(/\.$/, '');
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
  /** The run's pins plus the names pinned when the decisions were frozen. */
  private pins: Readonly<Record<string, string>> | null = null;
  private result: PhaseResult | null = null;
  /** `prepare` ran: decisions are frozen, no question is asked or answered any more. */
  private frozen = false;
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
    const preDeclined = canonicalSet(this.host.preDeclined ?? []);
    const only = this.host.only === undefined ? undefined : canonicalSet(this.host.only);
    const proxied = new Map<string, readonly string[]>();
    for (const entry of input.proxied ?? []) {
      const origin = canonical(entry.origin);
      if (origin !== null) proxied.set(origin, entry.upstreams);
    }
    for (const raw of input.runOrigins) {
      const origin = canonical(raw);
      if (origin === null || this.decisions.has(origin)) continue;
      if (!isProbeLoopbackHost(new URL(origin).hostname, input.hostPins)) {
        this.decisions.set(origin, 'non_loopback');
      } else if (only !== undefined && !only.has(origin)) {
        // Outside the front end's probe origin list: never asked, never probed.
        this.decisions.set(origin, 'not_answered');
        this.host.log(
          'info',
          `security probes will not run against ${origin}: it is not in the allowed probe origins`,
        );
      } else if (preDeclined.has(origin)) {
        // Declined before the run: never asked, never probed.
        this.decisions.set(origin, 'declined');
        this.host.log(
          'info',
          `security probes will not run against ${origin}: they were declined for this run`,
        );
      } else if (managed.has(origin) && !proxied.has(origin)) {
        this.decisions.set(origin, 'managed');
      } else if (preAuthorised.has(origin)) {
        this.decisions.set(origin, 'pre_authorised');
      } else if (managed.has(origin)) {
        // Probes would reach the upstream through the proxy: asked like an attached app.
        this.host.log(
          'warn',
          `${origin} forwards requests to ${(proxied.get(origin) ?? []).join(', ')}; it is probed only when authorised for this run`,
        );
        this.ask(origin, 'attached', input.answerByMs, proxied.get(origin));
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
  private ask(
    origin: string,
    kind: 'attached' | 'reused',
    answerByMs: number | undefined,
    upstreams: readonly string[] = [],
  ): void {
    // Until an answer arrives, the origin is unanswered.
    this.decisions.set(origin, 'not_answered');
    const authorise = this.host.authorise;
    if (authorise === undefined || this.frozen) {
      this.host.log(
        'info',
        `security probes will not run against ${origin}: it was not authorised for this run`,
      );
      return;
    }
    const built = buildProbeAuthorisationRequest({
      origin,
      kind,
      ...(answerByMs === undefined ? {} : { answerByMs: Math.max(0, Math.round(answerByMs)) }),
    });
    // Known proxy destinations travel with the question, so a confirmation can name them.
    const shown = [...new Set(upstreams)]
      .filter((upstream) => upstream.length > 0 && upstream.length <= 2048)
      .slice(0, 8);
    const request: ProbeAuthorisationRequest =
      shown.length === 0 ? built : { ...built, upstreams: shown };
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

  /**
   * Settles every decision before PROBING starts (its phase event goes out after this): a managed
   * origin whose listener this run no longer owns is asked about like a reused one, open questions
   * get the answer grace, and whatever is still open then is withdrawn. Nothing changes afterwards;
   * a later answer is not accepted.
   */
  async prepare(input: {
    readonly appStarted: boolean;
    /** Whether the run still owns the listener of a managed origin (SPEC §3.4); absent: kept. */
    readonly ownsListener?: (origin: string) => Promise<boolean>;
  }): Promise<void> {
    if (!this.active || this.frozen) return;
    const verify = input.ownsListener;
    if (input.appStarted && this.input !== null && verify !== undefined) {
      for (const [origin, status] of [...this.decisions]) {
        if (status !== 'managed') continue;
        const owned = await verify(origin).then(
          (value) => value,
          () => false,
        );
        if (owned) continue;
        this.host.log(
          'warn',
          `the listener on ${origin} is no longer the service this run started; it is treated as a reused service`,
        );
        this.ask(origin, 'reused', PROBE_LIMITS.answerGraceMs);
      }
    }
    await this.awaitAnswers();
    // An answer settled just before the grace ended still counts.
    if (this.questions.size > 0 && !this.host.work.aborted) await nextTurn();
    this.frozen = true;
    this.withdraw(true);
    if (input.appStarted && this.input !== null) this.pins = await this.pinHosts(this.input);
  }

  /**
   * Pins the host name of every eligible origin that is neither an address literal nor pinned
   * yet; an origin whose name cannot be pinned to a loopback address becomes `non_loopback`.
   */
  private async pinHosts(input: ProbeOriginsInput): Promise<Readonly<Record<string, string>>> {
    const pins: Record<string, string> = {};
    for (const [name, address] of Object.entries(input.hostPins)) pins[bareHost(name)] = address;
    const pinHost = this.host.pinHost;
    if (pinHost === undefined) return pins;
    const names = new Map<string, { origins: string[]; ports: number[] }>();
    for (const [origin, status] of this.decisions) {
      if (!ELIGIBLE.has(status)) continue;
      const url = new URL(origin);
      const name = bareHost(url.hostname);
      if (isIP(name) !== 0 || pins[name] !== undefined) continue;
      const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
      const entry = names.get(name) ?? { origins: [], ports: [] };
      entry.origins.push(origin);
      if (!entry.ports.includes(port)) entry.ports.push(port);
      names.set(name, entry);
    }
    // A stopped run probes nothing anyway; its decisions stay as they were.
    const stopped = (): boolean => this.host.work.aborted;
    for (const [name, entry] of names) {
      if (stopped()) break;
      const pin = await pinHost(name, entry.ports).catch((): HostPin => ({ kind: 'unresolved' }));
      if (stopped()) break;
      if (pin.kind === 'pinned' && isLoopbackAddress(pin.address)) {
        pins[name] = pin.address;
        this.host.log('info', `security probes reach ${name} at ${pin.address} only`);
        continue;
      }
      const detail =
        pin.kind === 'refused'
          ? `it resolves to a non-loopback address (${pin.addresses.join(', ')})`
          : 'it could not be resolved to a loopback address';
      for (const origin of entry.origins) {
        this.decisions.set(origin, 'non_loopback');
        this.host.log('warn', `security probes will not run against ${origin}: ${detail}`);
      }
    }
    return pins;
  }

  /** At least one origin is managed or authorised (after `prepare`). */
  hasEligible(): boolean {
    return [...this.decisions.values()].some((status) => ELIGIBLE.has(status));
  }

  /** Runs PROBING; resolves when the probes ended (completed, stopped or not run). */
  async probe(input: ProbePhaseInput): Promise<void> {
    const factory = this.host.stage;
    if (!this.active || factory === undefined || this.result !== null) return;
    if (!this.frozen) await this.prepare({ appStarted: input.appStarted });
    if (!input.appStarted || this.input === null) {
      this.notRun('app_not_started');
      return;
    }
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
      hostPins: this.pins ?? origins.hostPins,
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
    const probes: ProbeResultSummary[] = [];
    /** Why the remaining probes do not run (the budget signal aborted or the cap is spent). */
    let stop: ProbeStopReason | null = null;
    let incomplete: ProbeStopReason | null = null;
    /** The stage failed outside a stop: incomplete without a stop reason. */
    let failed = false;
    let clients: ProbeClients | undefined;
    const log = (level: LogLevel, text: string): void => {
      this.host.log(level, redactProbeText(text, redactor));
    };
    try {
      clients = stage.createClients({
        scope,
        budget,
        redactor,
        surface,
        loginSpec: input.loginSpec,
        credentials: input.credentials,
      });
      // One check at a time: its findings are reported as soon as it returns, so a later check
      // cut short by the deadline never takes an earlier one's findings with it.
      for (const id of PROBE_ORDER) {
        if (stop === null && budget.signal.aborted) stop = 'deadline';
        if (stop === null && budget.used >= PROBE_LIMITS.maxRequests) stop = 'budget';
        if (stop !== null) {
          incomplete = worse(incomplete, stop);
          probes.push({ id, status: 'not_run', reason: stop, requests: 0, findings: 0 });
          continue;
        }
        let outcome: ProbeRunResult | null = null;
        try {
          outcome = await settleWithin(
            stage.run({
              runId: this.host.runId,
              surface,
              scope,
              clients,
              budget,
              redactor,
              probes: [id],
              log: (level, text) => {
                this.host.log(level, text);
              },
            }),
            budget.signal,
            STOP_GRACE_MS,
          );
        } catch (error) {
          if (!budget.signal.aborted) {
            log(
              'warn',
              `the ${id} probe failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        const own = outcome?.probes.find((probe) => probe.id === id);
        if (outcome === null || own === undefined) {
          // Nothing came back in time: what it charged is reported, as incomplete.
          const reason = budget.signal.aborted ? 'deadline' : null;
          if (reason !== null) {
            stop = reason;
            incomplete = worse(incomplete, reason);
          }
          probes.push({
            id,
            status: 'incomplete',
            ...(reason === null ? {} : { reason }),
            requests: Math.min(budget.usedBy(id), PROBE_CAPS[id]),
            findings: 0,
          });
          continue;
        }
        probes.push(this.commit(own));
        if (outcome.status === 'incomplete') incomplete = worse(incomplete, outcome.reason);
      }
    } catch (error) {
      if (!signal.aborted) {
        log(
          'warn',
          `security probes failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (signal.aborted) incomplete = worse(incomplete, 'deadline');
      else failed = true;
    } finally {
      await clients?.close().catch(() => undefined);
      budget.dispose();
    }
    const charged = probes.reduce((sum, probe) => sum + probe.requests, 0);
    const status =
      failed || incomplete !== null || probes.some(isIncomplete) ? 'incomplete' : 'completed';
    this.result = {
      status,
      ...(status === 'incomplete' && incomplete !== null ? { reason: incomplete } : {}),
      probes,
      requests: Math.min(PROBE_LIMITS.maxRequests, Math.max(budget.used, charged)),
    };
    const total = probes.reduce((sum, probe) => sum + probe.findings, 0);
    this.host.log(
      'info',
      `security probes ${status}: ${String(this.result.requests)} request(s), ${String(total)} finding(s)`,
    );
  }

  /** Reports one check's findings now and returns its summary entry. */
  private commit(probe: ProbeOutcome): ProbeResultSummary {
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
    return {
      id: probe.id,
      status: probe.status,
      ...(reason === undefined ? {} : { reason }),
      requests: Math.min(probe.requests, PROBE_CAPS[probe.id]),
      findings: probe.status === 'not_run' ? 0 : findings,
    };
  }

  /**
   * One candidate as a finding: the structural target (secret-holding path segments masked, also
   * when percent-encoded), the group key on it, and its redacted exchanges as evidence.
   */
  private reportCandidate(candidate: ProbeCandidate): void {
    const parts = probeFinding(candidate, {
      runId: this.host.runId,
      redactor: this.host.redactor(),
    });
    this.host.report(parts.draft, parts.exchanges);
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

/** Most severe stop first: a cancel outranks the deadline, the deadline the budget. */
const STOP_RANK: Readonly<Record<ProbeStopReason, number>> = {
  cancelled: 3,
  deadline: 2,
  budget: 1,
};

function worse(a: ProbeStopReason | null, b: ProbeStopReason): ProbeStopReason {
  return a === null || STOP_RANK[b] > STOP_RANK[a] ? b : a;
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
