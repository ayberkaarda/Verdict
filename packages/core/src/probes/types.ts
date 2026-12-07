// Cross-package types of the PROBING phase (SPEC §4.6, §9.7): what the crawler captures for the
// probes, the probe scope and its refusals, the policed HTTP and browser handles the checks use,
// the request budget, the candidates the checks report and the input and result of one probe run.
//
// Secrets never reach a publishable field. Checks see responses through `text()` (a method, so a
// diagnostic `JSON.stringify` of a response carries no body) and publish only branded values:
// `ProbeExchange` (built by `createProbeExchange`) and `RedactedText` (built by the redactor
// boundary). Credentials and session cookies stay inside the probe browser and client: checks
// hold opaque, origin-bound `ProbeSession` and action handles and an identity predicate, never a
// password, a username or a cookie value. Every handle a check gets is bound to its own probe.

import type {
  LogLevel,
  ProbeAuthorisationRequest,
  ProbeId,
  ProbeNotRunReason,
  ProbeOriginDecision,
  Severity,
} from '@verdict/shared';
import type { LoginSpec } from '../auth/bootstrap.js';
import type { TestCredentialSource } from '../auth/credentials.js';
import type { Redactor } from '../security/redactor.js';

// ---------------------------------------------------------------------------------------------
// Rules

/** The rule id each probe reports its findings under (`findings.rule_id`). */
export interface ProbeRuleIds {
  readonly verbose_errors: 'probe.errors.stack-trace';
  readonly reflected_xss: 'probe.xss.reflected';
  readonly open_redirect: 'probe.redirect.open';
  readonly idor: 'probe.idor.id-manipulation';
  readonly auth_bypass: 'probe.auth.session-after-logout';
  readonly rate_limit: 'probe.auth.no-rate-limit';
}
export type ProbeRuleId = ProbeRuleIds[ProbeId];

/** The methods a probe may send. POST goes only to a registered login or logout form action. */
export type ProbeMethod = 'GET' | 'HEAD' | 'POST';

// ---------------------------------------------------------------------------------------------
// Surface captured by the crawler (`CrawlOptions.captureSurface`)

/** One named input of a captured form. Values are never captured. */
export interface CapturedFormInput {
  readonly name: string;
  /** Lower-case `type` of an input (`text`, `password`, `hidden`, ...), or `textarea`/`select`. */
  readonly type: string;
}

/** A form on a crawled page (same origin as the page or not; the probe scope decides). */
export interface CapturedForm {
  /** The crawled page the form is on (redacted, like `CrawledPage.url`). */
  readonly pageUrl: string;
  /** The resolved absolute action URL (redacted). */
  readonly action: string;
  readonly method: 'GET' | 'POST';
  /** Named inputs in document order, at most 32. */
  readonly inputs: readonly CapturedFormInput[];
  /** The form has a password input (a login form candidate). */
  readonly hasPassword: boolean;
}

/** A same-origin link with a query string, as the parameterised probes need it. */
export interface CapturedQueryLink {
  /** The absolute link URL (redacted). */
  readonly url: string;
  /** The crawled page the link is on (redacted). */
  readonly pageUrl: string;
  /** Query parameter names, in order, without values. */
  readonly params: readonly string[];
}

/** A logout link or form the crawler did not follow (`SESSION_ENDING`). */
export interface CapturedSessionLink {
  /** The absolute link href or form action (redacted). */
  readonly url: string;
  /** The crawled page it is on (redacted). */
  readonly pageUrl: string;
  readonly via: 'link' | 'form';
  readonly method: 'GET' | 'POST';
  /** Visible text, redacted and capped at 80 characters. */
  readonly label: string;
}

// ---------------------------------------------------------------------------------------------
// Surface handed to the checks

/** A crawled page as the probes see it. */
export interface ProbeSurfacePage {
  /** Final URL (redacted). */
  readonly url: string;
  readonly status: number | null;
  readonly title: string | null;
  /** The page was reached with the run's logged-in storage state. */
  readonly authenticated: boolean;
}

/**
 * Everything the checks may target, built from the crawl, the discovered routes and the login
 * spec. It holds no credential: `hasCredentials` only says whether the probe browser can log in.
 */
export interface ProbeSurface {
  /** In-scope origins (a subset of `ProbeScope.origins`) the surface was filtered to. */
  readonly origins: readonly string[];
  readonly pages: readonly ProbeSurfacePage[];
  readonly forms: readonly CapturedForm[];
  readonly queryLinks: readonly CapturedQueryLink[];
  readonly sessionLinks: readonly CapturedSessionLink[];
  /** Relative app paths of discovered routes (`/orders/1`). */
  readonly routes: readonly string[];
  /** How to log in; null without a login spec. */
  readonly loginSpec: LoginSpec | null;
  /** Test credentials exist for the probe login (the values stay in the probe browser). */
  readonly hasCredentials: boolean;
}

// ---------------------------------------------------------------------------------------------
// Brands

declare const probeBrand: unique symbol;

/**
 * Text that went through the redactor and a length cap (`redactProbeText` in limits.ts): the only
 * text a check may publish (observations, exchange fields, log lines). A raw response body is a
 * plain `string` and is not assignable to it.
 */
export type RedactedText = string & { readonly [probeBrand]: 'redacted_text' };

// ---------------------------------------------------------------------------------------------
// Scope and refusals

/** Why a probe request or an origin was refused. Every code is terminal for that request. */
export type ProbeRefusalCode =
  /** The URL could not be parsed or is not http(s). */
  | 'invalid_url'
  /** The host is not a loopback literal, `localhost` or a name pinned to loopback. */
  | 'non_loopback'
  /** The origin is not in the run's verified OriginSet. */
  | 'not_in_origin_set'
  /** The origin is in the run but neither managed nor authorised. */
  | 'not_authorised'
  /** The user declined probes for the origin. */
  | 'declined'
  /** The method is not in `PROBE_METHODS`. */
  | 'method_not_allowed'
  /** A POST to anything but a registered login or logout form action. */
  | 'post_not_allowed'
  /** A session used on a URL of another canonical origin (checked before cookies are attached). */
  | 'session_origin'
  /** A login or logout action handle this browser did not issue. */
  | 'unknown_action'
  /** The shared request cap or the probe's own cap is spent. */
  | 'budget';

/** Thrown before anything is sent when a probe request is outside the scope or the budget. */
export class ProbeRefusedError extends Error {
  override readonly name = 'ProbeRefusedError';
  constructor(
    readonly code: ProbeRefusalCode,
    message: string,
  ) {
    super(message);
  }
}

/** What `ProbeScope.build` needs. Origins are normalised (`http://127.0.0.1:3000`). */
export interface ProbeScopeInput {
  /** The run's final OriginSet. */
  readonly runOrigins: readonly string[];
  /** Origins of services this run started from a trusted workspace (status `up`). */
  readonly managedOrigins: readonly string[];
  /** Origins authorised for this run, with how (`pre_authorised` or `answered`). */
  readonly authorisedOrigins: ReadonlyMap<string, 'pre_authorised' | 'answered'>;
  /** Origins the user declined (`declined`) or never answered (`not_answered`). */
  readonly refusedOrigins?: ReadonlyMap<string, 'declined' | 'not_answered'>;
  /** Host name -> verified address (SPEC §4.6): a name pinned to loopback counts as loopback. */
  readonly hostPins: Readonly<Record<string, string>>;
}

/**
 * The origins probes may reach, always narrower than the run's OriginSet: in the set, loopback,
 * and managed or authorised. The first of the three enforcement layers (with SafeHttpClient and
 * NetworkPolicy). Checks get this read-only view.
 */
export interface ProbeScope {
  /** In-scope origins (canonical), in run order; empty means PROBING does not run. */
  readonly origins: readonly string[];
  /** Every run origin and every authorised origin with its decision. */
  readonly decisions: readonly ProbeOriginDecision[];
  /** Host pins of in-scope names (for the probe client and browser contexts). */
  readonly hostPins: Readonly<Record<string, string>>;
  /** `true` when the URL's origin is in scope. */
  has(url: string | URL): boolean;
  /**
   * Returns the parsed URL, or throws `ProbeRefusedError` unless the URL is in scope, its host is
   * loopback, the method is allowed and a POST goes to a registered form action.
   */
  assertTarget(url: string | URL, method: ProbeMethod): URL;
}

/**
 * The scope as the probe browser holds it: only the browser adapter registers the login and
 * logout form actions it verified, and it never hands this view to a check.
 */
export interface ProbeScopeController extends ProbeScope {
  /** Registers a verified login or logout form action (in scope) as a POST target. */
  allowPost(actionUrl: string | URL): void;
}

/** Builds a scope; implemented by `probes/scope.ts`. */
export type ProbeScopeFactory = (input: ProbeScopeInput) => ProbeScopeController;

// ---------------------------------------------------------------------------------------------
// Budget

/** What a budget debit is charged for: an HTTP request, a navigation or a form submit. */
export type ProbeDebitKind = 'http' | 'navigation' | 'submit';

/**
 * The run's probe request budget: one shared cap (`PROBE_LIMITS.maxRequests`) over all probes
 * and origins, a cap per probe (`PROBE_CAPS`), and the PROBING time budget. Held by the runner and
 * the clients; checks see a {@link ProbeCheckBudget}.
 */
export interface ProbeBudget {
  /** Requests charged so far, over all probes. */
  readonly used: number;
  /** Requests charged to one probe so far. */
  usedBy(probe: ProbeId): number;
  /** Requests the probe may still send (the smaller of its cap and the shared remainder). */
  remaining(probe: ProbeId): number;
  /** Charges one request before it is sent; throws `ProbeRefusedError('budget')` when spent. */
  debit(probe: ProbeId, kind: ProbeDebitKind): void;
  /** Milliseconds left of PROBING (never negative). */
  remainingMs(): number;
  /** Aborts at the PROBING deadline, the run deadline or a cancel. */
  readonly signal: AbortSignal;
}

/** The budget as one check sees it: read-only, for its own probe. */
export interface ProbeCheckBudget {
  /** Requests charged to this probe so far. */
  used(): number;
  /** Requests this probe may still send. */
  remaining(): number;
  remainingMs(): number;
  readonly signal: AbortSignal;
}

// ---------------------------------------------------------------------------------------------
// Exchanges

/** Response headers an exchange may record; never `set-cookie`, `cookie` or `authorization`. */
export type ProbeExchangeHeader =
  | 'content-type'
  | 'content-length'
  | 'location'
  | 'retry-after'
  | 'ratelimit-limit'
  | 'ratelimit-remaining'
  | 'ratelimit-reset'
  | 'x-ratelimit-limit'
  | 'x-ratelimit-remaining'
  | 'x-ratelimit-reset'
  | 'www-authenticate'
  | 'cache-control';

/**
 * One probe request and its response, redacted and capped (`PROBE_LIMITS.exchangeMaxBytes`): the
 * only form in which traffic leaves a check. Built only by `createProbeExchange` (limits.ts),
 * which the probe client and browser call; owned by a finding as `http_response` evidence (at
 * most `PROBE_LIMITS.maxExchangesPerFinding`). Request headers are not recorded.
 */
export interface ProbeExchange {
  readonly [probeBrand]: 'probe_exchange';
  readonly kind: 'probe_exchange';
  readonly probe: ProbeId;
  readonly method: ProbeMethod;
  /** Request URL, redacted. */
  readonly url: RedactedText;
  /** Response status; null when no response arrived (timeout, transport failure). */
  readonly status: number | null;
  /** Allowlisted response headers, redacted values. */
  readonly headers: Readonly<Partial<Record<ProbeExchangeHeader, RedactedText>>>;
  /** Start of the response body, redacted, at most `PROBE_LIMITS.evidenceBodyChars`. */
  readonly bodyExcerpt: RedactedText;
  readonly bodyTruncated: boolean;
  readonly durationMs: number;
}

/** What `createProbeExchange` takes: raw request and response data, redacted and capped there. */
export interface ProbeExchangeInput {
  readonly probe: ProbeId;
  readonly method: ProbeMethod;
  readonly url: string;
  readonly status: number | null;
  /** Lower-case names; anything outside {@link ProbeExchangeHeader} is dropped. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly durationMs: number;
}

/**
 * A probe response as a check reads it. Not publishable: `text()` is raw; findings carry
 * `exchange` and text passed through `ProbeCheckContext.redact`.
 */
export interface ProbeResponse {
  readonly status: number;
  /** Lower-case names; repeated headers joined with ", "; `set-cookie` removed. */
  readonly headers: Readonly<Record<string, string>>;
  /** The `location` header of a 3xx, resolved against the request URL; null otherwise. */
  readonly location: string | null;
  /** The decoded body, at most `PROBE_LIMITS.maxResponseBytes` (empty for HEAD and 3xx). */
  text(): string;
  readonly durationMs: number;
  /** The redacted record of this exchange. */
  readonly exchange: ProbeExchange;
}

// ---------------------------------------------------------------------------------------------
// Sessions, actions and policed handles

/**
 * An opaque probe login, bound to the canonical origin it logged in on. The cookies it stands
 * for are a snapshot taken at login and stay in the probe browser and client; a check can only
 * pass the handle back, and only for URLs on that origin.
 */
export interface ProbeSession {
  readonly [probeBrand]: 'probe_session';
  readonly id: string;
  /** Canonical origin (`new URL(...).origin`). */
  readonly origin: string;
}

/**
 * Whether a text names the logged-in probe user (the IDOR ownership signal). The username itself
 * is not exposed.
 */
export interface ProbeIdentity {
  mentions(text: string): boolean;
}

/** The login form the probe browser verified (login spec + surface) and registered for POST. */
export interface ProbeLoginAction {
  readonly [probeBrand]: 'probe_login_action';
  readonly id: string;
  readonly origin: string;
  /** Structural target of the action (`origin + pathname`, masked). */
  readonly target: RedactedText;
}

/** A logout link or form the probe browser verified from the surface (in scope, same origin). */
export interface ProbeLogoutAction {
  readonly [probeBrand]: 'probe_logout_action';
  readonly id: string;
  readonly origin: string;
  /** Structural target of the action (`origin + pathname`, masked). */
  readonly target: RedactedText;
  readonly via: 'link' | 'form';
  readonly method: 'GET' | 'POST';
}

/** Options of one GET or HEAD; redirects are never followed (a 3xx comes back as is). */
export interface ProbeGetOptions {
  readonly method?: 'GET' | 'HEAD';
  /**
   * Replays this session's cookie snapshot; anonymous when absent. The client throws
   * `ProbeRefusedError('session_origin')` before attaching cookies when the URL's canonical origin
   * is not `session.origin`.
   */
  readonly session?: ProbeSession;
}

/**
 * The probe HTTP client of one check, charged to that check's probe. Every call runs
 * `scope.assertTarget` and `budget.debit` first, sends the probe headers
 * (`PROBE_USER_AGENT_PREFIX`, `PROBE_HEADER`), and goes through a SafeHttpClient limited to the
 * scope's origins, loopback only, GET/HEAD, manual redirects (the `Location` is never contacted).
 */
export interface ProbeHttp {
  get(url: string, options?: ProbeGetOptions): Promise<ProbeResponse>;
}

export type ProbeLoginResult =
  | { readonly ok: true; readonly session: ProbeSession; readonly identity: ProbeIdentity }
  | { readonly ok: false; readonly reason: 'no_credentials' | 'no_login_page' | 'login_failed' };

export type ProbeLogoutResult =
  | { readonly ok: true; readonly exchange: ProbeExchange | null }
  | { readonly ok: false; readonly reason: 'no_logout' };

/** One failed login of the synthetic rate-limit user. */
export interface ProbeLoginAttempt {
  /** Status of the response to the submit; null when none arrived. */
  readonly status: number | null;
  /** Lower-case names, `set-cookie` removed. */
  readonly headers: Readonly<Record<string, string>>;
  /** Visible text of the page after the submit, capped (not publishable). */
  text(): string;
  readonly durationMs: number;
  readonly exchange: ProbeExchange;
}

/**
 * The probe browser of one check, charged to that check's probe: a policed context limited to
 * the scope's origins, loopback only, with a request guard that aborts every method but GET and
 * HEAD except a POST to an action the browser registered itself. Every navigation and submit runs
 * `scope.assertTarget` and `budget.debit` first.
 */
export interface ProbeBrowser {
  /** The verified login form; null without a login spec or when it is out of scope. */
  loginAction(): ProbeLoginAction | null;
  /** The verified logout links and forms of the surface (in scope), in surface order. */
  logoutActions(): readonly ProbeLogoutAction[];
  /** Logs in with the configured test credentials through the login spec, in a probe context. */
  login(): Promise<ProbeLoginResult>;
  /**
   * Logs `session` out through `action` (clicks the link or submits the form). Throws
   * `ProbeRefusedError('unknown_action')` for a handle this browser did not issue and
   * `('session_origin')` when the action is on another origin than the session.
   */
  logout(session: ProbeSession, action: ProbeLogoutAction): Promise<ProbeLogoutResult>;
}

/** The rate-limit probe's browser: the only one that can send synthetic login attempts. */
export interface ProbeRateLimitBrowser extends ProbeBrowser {
  /**
   * One login attempt of the synthetic user `verdict-probe-<nonce>@example.invalid` with a random
   * password through the verified login action; never the configured account.
   */
  attemptSyntheticLogin(nonce: string): Promise<ProbeLoginAttempt>;
}

/** The browser handle a check of probe `P` gets. */
export type ProbeBrowserFor<P extends ProbeId> = P extends 'rate_limit'
  ? ProbeRateLimitBrowser
  : ProbeBrowser;

/** The handles of one check, bound to its probe id (it cannot charge another probe). */
export interface ProbeHandles<P extends ProbeId> {
  readonly http: ProbeHttp;
  /** Null when no browser can be used (the browser probes are then `not_run`). */
  readonly browser: ProbeBrowserFor<P> | null;
}

/** The handles one probe run uses; created after the scope is built. */
export interface ProbeClients {
  /** Handles charged to `probe`; the runner calls it once per check. */
  forProbe<P extends ProbeId>(probe: P): ProbeHandles<P>;
  /** Closes the probe browser contexts and the HTTP agent. */
  close(): Promise<void>;
}

/** Creates the probe handles; implemented by `probes/client.ts` and `probes/browser.ts`. */
export type ProbeClientFactory = (input: {
  readonly scope: ProbeScopeController;
  readonly budget: ProbeBudget;
  readonly redactor: Redactor;
  /** The surface the login and logout actions are verified from. */
  readonly surface: ProbeSurface;
  /** How the probe browser logs in; null disables the login probes. */
  readonly loginSpec: LoginSpec | null;
  /**
   * The run's test credential source. Loaded values join the run redactor and stay inside the
   * probe browser; null disables the login probes.
   */
  readonly credentials: TestCredentialSource | null;
}) => ProbeClients;

// ---------------------------------------------------------------------------------------------
// Candidates

/** An observation of a candidate; `exchanges` are indexes into its `exchanges`. */
export interface ProbeObservation {
  /** Redacted, at most 300 characters. */
  readonly text: RedactedText;
  readonly exchanges: readonly number[];
}

/** What a check supplies; rule, severity, verification and confidence come from the constructor. */
export interface ProbeCandidateDraft {
  /** The in-scope origin probed. */
  readonly origin: string;
  /**
   * `structuralUrl(origin + pathname)`; IDOR templates the id segment as `{id}`. With `ruleId`
   * it is the score key; the finding's group key is `probe:<ruleId>:<target>`.
   */
  readonly target: string;
  /** Fixed wording of the check, never response data. */
  readonly title: string;
  readonly hypothesis: string;
  readonly recommendation: string;
  readonly observations: readonly ProbeObservation[];
  /** Redacted exchanges that prove it, 1 to `PROBE_LIMITS.maxExchangesPerFinding`. */
  readonly exchanges: readonly ProbeExchange[];
}

interface ProbeCandidateBase<P extends ProbeId> extends ProbeCandidateDraft {
  readonly [probeBrand]: 'probe_candidate';
  readonly probe: P;
  readonly ruleId: ProbeRuleIds[P];
  readonly severity: Severity;
}

/**
 * A finding the check proved (counted by the security score). Built by `probeCandidate` or
 * `idorCandidate` (limits.ts) with the rule's confidence.
 */
export type DeterministicProbeCandidate<P extends ProbeId = ProbeId> = ProbeCandidateBase<P> & {
  readonly verification: 'deterministic';
  readonly confidence: number;
};

/** An IDOR without an ownership signal: shown, not scored (`IDOR_UNVERIFIED_CONFIDENCE`). */
export type UnverifiedProbeCandidate = ProbeCandidateBase<'idor'> & {
  readonly verification: 'unverified';
  readonly confidence: number;
};

export type ProbeCandidate<P extends ProbeId = ProbeId> =
  DeterministicProbeCandidate<P> | (P extends 'idor' ? UnverifiedProbeCandidate : never);

// ---------------------------------------------------------------------------------------------
// Checks and the probe run

/** Why a probe stopped early. */
export type ProbeStopReason = 'budget' | 'deadline' | 'cancelled';

/** Reasons a single check gives for not running (the run-level reasons are the orchestrator's). */
export type ProbeCheckNotRunReason = Exclude<
  ProbeNotRunReason,
  'mode' | 'app_not_started' | 'not_authorised' | 'non_loopback'
>;

/** What one check returns; a `not_run` or `incomplete` outcome names its reason. */
export type ProbeCheckOutcome =
  | { readonly status: 'completed'; readonly candidates: readonly ProbeCandidate[] }
  | {
      readonly status: 'incomplete';
      /**
       * Why it stopped early; absent when it ran to the end without covering its targets (every
       * request failed in transport, or the check failed unexpectedly).
       */
      readonly reason?: ProbeStopReason;
      readonly candidates: readonly ProbeCandidate[];
    }
  | {
      readonly status: 'not_run';
      readonly reason: ProbeCheckNotRunReason;
      readonly candidates: readonly [];
    };

/** What the check of probe `P` may use; every handle is bound to `P`. */
export interface ProbeCheckContext<P extends ProbeId = ProbeId> {
  readonly probe: P;
  readonly surface: ProbeSurface;
  readonly scope: ProbeScope;
  readonly http: ProbeHttp;
  readonly browser: ProbeBrowserFor<P> | null;
  readonly budget: ProbeCheckBudget;
  /** 12 lower-case hex characters, fresh per call. */
  nonce(): string;
  /** Redacts and caps text for an observation or a log line (default cap 300 characters). */
  redact(text: string, maxChars?: number): RedactedText;
  /**
   * Builds a redacted exchange from data the check derived itself (`createProbeExchange` with the
   * run redactor), e.g. a structure-only record of another user's response (IDOR).
   */
  exchange(input: ProbeExchangeInput): ProbeExchange;
  log(level: LogLevel, text: RedactedText): void;
}

/** One probe (`probes/checks/*.ts`). */
export interface ProbeCheck<P extends ProbeId = ProbeId> {
  readonly id: P;
  run(context: ProbeCheckContext<P>): Promise<ProbeCheckOutcome>;
}

/** The outcome of one probe in a run, with the requests charged to it. */
export type ProbeOutcome = ProbeCheckOutcome & { readonly id: ProbeId; readonly requests: number };

/** What `runProbes` needs: the scope is already built and non-empty. */
export interface ProbeRunInput {
  readonly runId: string;
  readonly surface: ProbeSurface;
  readonly scope: ProbeScope;
  readonly clients: ProbeClients;
  readonly budget: ProbeBudget;
  readonly redactor: Redactor;
  /** Probes to run, in `PROBE_ORDER`; defaults to all. */
  readonly probes?: readonly ProbeId[];
  log(level: LogLevel, text: RedactedText): void;
}

/**
 * The result of one probe run, discriminated by status like the summary it feeds. It carries
 * candidates (redacted exchanges only) and counts; the orchestrator turns candidates into
 * findings and builds the `ProbeSummary` (origins, finding counts) itself.
 */
export type ProbeRunResult =
  | {
      readonly status: 'completed';
      readonly probes: readonly ProbeOutcome[];
      readonly requests: number;
    }
  | {
      readonly status: 'incomplete';
      readonly reason: ProbeStopReason;
      readonly probes: readonly ProbeOutcome[];
      readonly requests: number;
    };

/** The PROBING stage the orchestrator calls; the default is `runProbes`. */
export interface ProbeStage {
  readonly createScope: ProbeScopeFactory;
  readonly createClients: ProbeClientFactory;
  run(input: ProbeRunInput): Promise<ProbeRunResult>;
}

// ---------------------------------------------------------------------------------------------
// Authorisation

/**
 * Asks the front end to authorise probes against one attached or reused loopback origin, once,
 * as soon as the OriginSet is final. `true` authorises it for this run only; anything else, an
 * abort or no answer before PROBING starts (plus `PROBE_LIMITS.answerGraceMs`) declines it.
 * Matches the shape of `RunPrompts.approveOpenApi`. Build the request with
 * `buildProbeAuthorisationRequest` (limits.ts).
 */
export type AuthoriseProbes = (
  request: ProbeAuthorisationRequest,
  remainingMs: number,
  context: { readonly runId: string; readonly signal: AbortSignal },
) => Promise<boolean>;
