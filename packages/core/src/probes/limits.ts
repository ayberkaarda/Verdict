// Fixed limits and rule metadata of the security probes (SPEC §9.7), and the boundary every
// publishable probe value goes through. Every probe request is charged against
// `PROBE_LIMITS.maxRequests` (shared by all probes and origins) and its probe's cap in
// `PROBE_CAPS`. Redacted text, exchanges and candidates are built only here, so a raw response
// body or header can never reach a finding, an event or a log line by assignment.

import {
  canonicalProbeOrigin,
  PROBE_LOGIN_ATTEMPTS,
  PROBE_LOGIN_PROBES,
  PROBE_MAX_REQUESTS,
  PROBE_REQUEST_CAPS,
  type ProbeAuthorisationRequest,
  type ProbeId,
  type Severity,
} from '@verdict/shared';
import type { Redactor } from '../security/redactor.js';
import type {
  DeterministicProbeCandidate,
  ProbeCandidateDraft,
  ProbeExchange,
  ProbeExchangeHeader,
  ProbeExchangeInput,
  ProbeMethod,
  ProbeRuleIds,
  RedactedText,
  UnverifiedProbeCandidate,
} from './types.js';

export const PROBE_LIMITS = {
  /** HTTP requests, browser navigations and form submits over the whole run. */
  maxRequests: PROBE_MAX_REQUESTS,
  /** One probe request in flight at a time. */
  maxInFlight: 1,
  requestTimeoutMs: 5_000,
  /** Response bodies are read up to this size (bigger bodies are cut, not refused). */
  maxResponseBytes: 1024 * 1024,
  /** Characters of a response body kept in a `ProbeExchange`. */
  evidenceBodyChars: 1_024,
  /** Characters of an exchange URL. */
  exchangeUrlChars: 512,
  /** Characters of one recorded header value. */
  exchangeHeaderChars: 256,
  /** Upper bound of one serialised exchange (body, URL and headers caps keep it below). */
  exchangeMaxBytes: 2_048,
  /** Exchanges a finding may own as `http_response` evidence. */
  maxExchangesPerFinding: 3,
  /** Characters of an observation (SPEC §6). */
  observationChars: 300,
  /** Evidence ids an observation may cite (SPEC §6). */
  maxObservationExchanges: 5,
  /** Paths listed in one observation (verbose errors). */
  maxObservationPaths: 8,
  /** Browser click, fill or navigation timeout. */
  browserActionMs: 5_000,
  /** An unanswered authorisation is withdrawn this long after PROBING starts. */
  answerGraceMs: 2_000,
  /** Origins a run may be pre-authorised for (`probeOrigins`). */
  maxAuthorisedOrigins: 8,
} as const;

/** Requests each probe may send at most (within the shared cap); the contract's caps. */
export const PROBE_CAPS: Readonly<Record<ProbeId, number>> = PROBE_REQUEST_CAPS;

/** Login attempts of the synthetic rate-limit user (stated in the authorisation request). */
export const RATE_LIMIT_ATTEMPTS = PROBE_LOGIN_ATTEMPTS;

/** Run order; the rate-limit probe goes last. */
export const PROBE_ORDER = [
  'verbose_errors',
  'reflected_xss',
  'open_redirect',
  'idor',
  'auth_bypass',
  'rate_limit',
] as const satisfies readonly ProbeId[];

/** Methods a probe may send; POST only to a registered login or logout form action. */
export const PROBE_METHODS = ['GET', 'HEAD', 'POST'] as const satisfies readonly ProbeMethod[];

/** Identification headers on every probe request (HTTP client and browser contexts). */
export const PROBE_USER_AGENT_PREFIX = 'Verdict-Probe/';
export const PROBE_HEADER = 'x-verdict-probe';

/** Response headers an exchange records (never `set-cookie`, `cookie`, `authorization`). */
export const PROBE_EXCHANGE_HEADERS = [
  'content-type',
  'content-length',
  'location',
  'retry-after',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'www-authenticate',
  'cache-control',
] as const satisfies readonly ProbeExchangeHeader[];

export interface ProbeRuleInfo<P extends ProbeId> {
  readonly ruleId: ProbeRuleIds[P];
  readonly severity: Severity;
  /** Confidence of a deterministic finding. */
  readonly confidence: number;
  /** Short title shown in the authorisation request. */
  readonly title: string;
}

export const PROBE_RULES: { readonly [P in ProbeId]: ProbeRuleInfo<P> } = {
  verbose_errors: {
    ruleId: 'probe.errors.stack-trace',
    severity: 'medium',
    confidence: 0.9,
    title: 'Verbose errors',
  },
  reflected_xss: {
    ruleId: 'probe.xss.reflected',
    severity: 'high',
    confidence: 0.95,
    title: 'Reflected XSS marker',
  },
  open_redirect: {
    ruleId: 'probe.redirect.open',
    severity: 'medium',
    confidence: 0.95,
    title: 'Open redirect',
  },
  idor: {
    ruleId: 'probe.idor.id-manipulation',
    severity: 'high',
    confidence: 0.85,
    title: 'IDOR (id manipulation)',
  },
  auth_bypass: {
    ruleId: 'probe.auth.session-after-logout',
    severity: 'high',
    confidence: 0.9,
    title: 'Session after logout',
  },
  rate_limit: {
    ruleId: 'probe.auth.no-rate-limit',
    severity: 'medium',
    confidence: 0.8,
    title: 'Login rate limit',
  },
};

/** Confidence of an IDOR finding without an ownership signal (shown, not scored). */
export const IDOR_UNVERIFIED_CONFIDENCE = 0.6;

// ---------------------------------------------------------------------------------------------
// Redaction boundary

const REDACTION_CHUNK = 4_096;

/**
 * Redacts the start of `text` and caps it at `maxChars`. The redactor streams, so a secret that
 * straddles a chunk boundary is still masked, and only as much input as the cap needs is read.
 */
function redactPrefix(
  text: string,
  redactor: Redactor,
  maxChars: number,
): { text: RedactedText; truncated: boolean } {
  const stream = redactor.stream();
  let out = '';
  let consumed = 0;
  while (consumed < text.length && out.length <= maxChars) {
    out += stream.push(text.slice(consumed, consumed + REDACTION_CHUNK));
    consumed += REDACTION_CHUNK;
  }
  if (consumed >= text.length && out.length <= maxChars) out += stream.end();
  const truncated = consumed < text.length || out.length > maxChars;
  return { text: out.slice(0, maxChars) as RedactedText, truncated };
}

/** Redacts and caps text for an observation or a log line (default `observationChars`). */
export function redactProbeText(
  text: string,
  redactor: Redactor,
  maxChars: number = PROBE_LIMITS.observationChars,
): RedactedText {
  return redactPrefix(text, redactor, maxChars).text;
}

const EXCHANGE_HEADERS: ReadonlySet<string> = new Set(PROBE_EXCHANGE_HEADERS);

/** Replaces a URL component that holds a secret, as written or percent-decoded. */
const URL_MASK = 'REDACTED';

/** Whether `text`, as written or percent-decoded (`+` as a space), holds a value the redactor masks. */
function hidesSecret(text: string, redactor: Redactor): boolean {
  if (text === '') return false;
  if (redactor.redact(text) !== text) return true;
  try {
    const decoded = decodeURIComponent(text.replace(/\+/g, ' '));
    return decoded !== text && redactor.redact(decoded) !== decoded;
  } catch {
    return false;
  }
}

/**
 * The URL with every path segment, query name or value and fragment that holds a secret (also
 * percent-encoded) replaced, and credentials dropped. Literal redaction alone misses an encoded
 * secret. A secret that spans components leaves only the origin.
 */
export function redactUrlComponents(input: string, redactor: Redactor): string {
  const url = URL.parse(input);
  if (url === null) return input;
  url.username = '';
  url.password = '';
  url.pathname = url.pathname
    .split('/')
    .map((segment) => (hidesSecret(segment, redactor) ? URL_MASK : segment))
    .join('/');
  if (url.search.length > 1) {
    url.search = url.search
      .slice(1)
      .split('&')
      .map((pair) => {
        const at = pair.indexOf('=');
        const name = at < 0 ? pair : pair.slice(0, at);
        const shownName = hidesSecret(name, redactor) ? URL_MASK : name;
        if (at < 0) return shownName;
        const value = pair.slice(at + 1);
        return `${shownName}=${hidesSecret(value, redactor) ? URL_MASK : value}`;
      })
      .join('&');
  }
  if (url.hash.length > 1 && hidesSecret(url.hash.slice(1), redactor)) url.hash = URL_MASK;
  const href = url.href;
  return hidesSecret(href.slice(url.origin.length), redactor) ? `${url.origin}/${URL_MASK}` : href;
}

/**
 * The only way to build a `ProbeExchange`: the URL, the allowlisted header values and the body
 * excerpt are redacted and capped. Called by the probe client and browser.
 */
export function createProbeExchange(input: ProbeExchangeInput, redactor: Redactor): ProbeExchange {
  const headers: Partial<Record<ProbeExchangeHeader, RedactedText>> = {};
  for (const [name, value] of Object.entries(input.headers)) {
    const lower = name.toLowerCase();
    if (!EXCHANGE_HEADERS.has(lower)) continue;
    headers[lower as ProbeExchangeHeader] = redactProbeText(
      value,
      redactor,
      PROBE_LIMITS.exchangeHeaderChars,
    );
  }
  const body = redactPrefix(input.body, redactor, PROBE_LIMITS.evidenceBodyChars);
  const exchange = {
    kind: 'probe_exchange',
    probe: input.probe,
    method: input.method,
    url: redactProbeText(
      redactUrlComponents(input.url, redactor),
      redactor,
      PROBE_LIMITS.exchangeUrlChars,
    ),
    status: input.status,
    headers,
    bodyExcerpt: body.text,
    bodyTruncated: body.truncated,
    durationMs: input.durationMs,
  };
  return exchange as ProbeExchange;
}

// ---------------------------------------------------------------------------------------------
// Candidates

function checkDraft(draft: ProbeCandidateDraft): void {
  const count = draft.exchanges.length;
  if (count < 1 || count > PROBE_LIMITS.maxExchangesPerFinding) {
    throw new RangeError(
      `a probe candidate cites 1 to ${String(PROBE_LIMITS.maxExchangesPerFinding)} exchanges`,
    );
  }
  if (draft.observations.length === 0) {
    throw new RangeError('a probe candidate has at least one observation');
  }
  for (const observation of draft.observations) {
    const refs = observation.exchanges;
    if (
      refs.length < 1 ||
      refs.length > PROBE_LIMITS.maxObservationExchanges ||
      refs.some((ref) => !Number.isInteger(ref) || ref < 0 || ref >= count)
    ) {
      throw new RangeError('an observation cites existing exchanges of its candidate');
    }
  }
}

/**
 * A proven finding of any probe but IDOR: rule id, severity and confidence come from
 * `PROBE_RULES`, verification is `deterministic`.
 */
export function probeCandidate<P extends Exclude<ProbeId, 'idor'>>(
  probe: P,
  draft: ProbeCandidateDraft,
): DeterministicProbeCandidate<P> {
  checkDraft(draft);
  const rule: ProbeRuleInfo<P> = PROBE_RULES[probe];
  const candidate = {
    ...draft,
    probe,
    ruleId: rule.ruleId,
    severity: rule.severity,
    verification: 'deterministic',
    confidence: rule.confidence,
  };
  return candidate as DeterministicProbeCandidate<P>;
}

/**
 * An IDOR finding: deterministic at the rule's confidence (0.85) only with an ownership signal,
 * otherwise unverified at `IDOR_UNVERIFIED_CONFIDENCE` (shown, never scored).
 */
export function idorCandidate(
  draft: ProbeCandidateDraft,
  ownership: boolean,
): DeterministicProbeCandidate<'idor'> | UnverifiedProbeCandidate {
  checkDraft(draft);
  const rule = PROBE_RULES.idor;
  const base = { ...draft, probe: 'idor', ruleId: rule.ruleId, severity: rule.severity };
  return ownership
    ? ({
        ...base,
        verification: 'deterministic',
        confidence: rule.confidence,
      } as DeterministicProbeCandidate<'idor'>)
    : ({
        ...base,
        verification: 'unverified',
        confidence: IDOR_UNVERIFIED_CONFIDENCE,
      } as UnverifiedProbeCandidate);
}

// ---------------------------------------------------------------------------------------------
// Authorisation request

/**
 * The authorisation request for `origin`, derived from the probes that would run: their caps,
 * GET and HEAD plus POST exactly when a login probe runs, and the synthetic login attempts
 * exactly when the rate-limit probe runs. It always passes `ProbeAuthorisationRequestSchema`.
 */
export function buildProbeAuthorisationRequest(input: {
  readonly origin: string;
  readonly kind: 'attached' | 'reused';
  /** Defaults to every probe. */
  readonly probes?: readonly ProbeId[];
  readonly answerByMs?: number;
}): ProbeAuthorisationRequest {
  const origin = canonicalProbeOrigin(input.origin);
  if (origin === null) throw new RangeError('not an http(s) origin');
  const enabled = new Set<ProbeId>(input.probes ?? PROBE_ORDER);
  const probes = PROBE_ORDER.filter((id) => enabled.has(id)).map((id) => ({
    id,
    title: PROBE_RULES[id].title,
    maxRequests: PROBE_CAPS[id],
  }));
  if (probes.length === 0) throw new RangeError('an authorisation request lists a probe');
  const login = PROBE_LOGIN_PROBES.some((id) => enabled.has(id));
  return {
    origin,
    kind: input.kind,
    probes,
    methods: login ? ['GET', 'HEAD', 'POST'] : ['GET', 'HEAD'],
    loginAttempts: enabled.has('rate_limit') ? RATE_LIMIT_ATTEMPTS : 0,
    ...(input.answerByMs === undefined ? {} : { answerByMs: input.answerByMs }),
  };
}
