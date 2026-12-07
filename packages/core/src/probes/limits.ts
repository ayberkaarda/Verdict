// Fixed limits and rule metadata of the security probes (SPEC §9.7). Every probe request is
// charged against `PROBE_LIMITS.maxRequests` (shared by all probes and origins) and its probe's
// cap in `PROBE_CAPS`.

import type { ProbeId, Severity } from '@verdict/shared';
import type { ProbeMethod, ProbeRuleIds } from './types.js';

export const PROBE_LIMITS = {
  /** HTTP requests, browser navigations and form submits over the whole run. */
  maxRequests: 150,
  /** One probe request in flight at a time. */
  maxInFlight: 1,
  requestTimeoutMs: 5_000,
  /** Response bodies are read up to this size (bigger bodies are cut, not refused). */
  maxResponseBytes: 1024 * 1024,
  /** Characters of a response body kept in a `ProbeExchange`. */
  evidenceBodyChars: 1_024,
  /** Upper bound of one serialised exchange. */
  exchangeMaxBytes: 2_048,
  /** Exchanges a finding may own as `http_response` evidence. */
  maxExchangesPerFinding: 3,
  /** Paths listed in one observation (verbose errors). */
  maxObservationPaths: 8,
  /** Browser click, fill or navigation timeout. */
  browserActionMs: 5_000,
  /** An unanswered authorisation is withdrawn this long after PROBING starts. */
  answerGraceMs: 2_000,
  /** Origins a run may be pre-authorised for (`probeOrigins`). */
  maxAuthorisedOrigins: 8,
} as const;

/** Requests each probe may send at most (within the shared cap). */
export const PROBE_CAPS = {
  verbose_errors: 12,
  reflected_xss: 16,
  open_redirect: 16,
  idor: 24,
  auth_bypass: 24,
  rate_limit: 20,
} as const satisfies Readonly<Record<ProbeId, number>>;

/** Login attempts of the synthetic rate-limit user (stated in the authorisation request). */
export const RATE_LIMIT_ATTEMPTS = PROBE_CAPS.rate_limit;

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

export interface ProbeRuleInfo<P extends ProbeId> {
  readonly ruleId: ProbeRuleIds[P];
  readonly severity: Severity;
  /** Confidence of a deterministic finding (IDOR without an ownership signal: 0.6, unverified). */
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
