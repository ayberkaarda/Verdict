// Probe payloads and detection patterns (SPEC §9.7): the reflected-XSS marker, the open-redirect
// payloads on the reserved `verdict-probe.invalid` host (never contacted), the stack-trace
// patterns of the verbose-error probe and the signals that a login is rate limited.

import { randomBytes } from 'node:crypto';

/** 12 lower-case hex characters. */
export function createNonce(): string {
  return randomBytes(6).toString('hex');
}

// ---------------------------------------------------------------------------------------------
// Reflected XSS

/**
 * The XSS marker: a unique word, both quote characters and a custom element named after the
 * nonce. It runs no script; only its raw (unescaped) reflection is reported.
 */
export function xssMarker(nonce: string): string {
  return `vrdct${nonce}"'<vrdct-${nonce}>`;
}

/** Whether `body` reflects the marker's element unescaped. */
export function reflectsXssMarker(body: string, nonce: string): boolean {
  return body.includes(`<vrdct-${nonce}>`);
}

/** Whether a `content-type` header value is HTML. */
export function isHtmlContentType(value: string | undefined): boolean {
  return value !== undefined && /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(value);
}

// ---------------------------------------------------------------------------------------------
// Open redirect

/** The reserved host redirect payloads point to (RFC 6761 `.invalid`, never resolved). */
export const REDIRECT_PROBE_HOST = 'verdict-probe.invalid';

/** Query parameter names that commonly carry a redirect destination, in probe order. */
export const REDIRECT_PARAMS: readonly string[] = [
  'next',
  'redirect',
  'redirect_uri',
  'redirect_url',
  'url',
  'return',
  'returnTo',
  'return_to',
  'continue',
  'dest',
  'destination',
  'goto',
  'r',
  'u',
];

const REDIRECT_PARAM_SET = new Set(REDIRECT_PARAMS.map((name) => name.toLowerCase()));

export function isRedirectParam(name: string): boolean {
  return REDIRECT_PARAM_SET.has(name.toLowerCase());
}

/** The absolute and the scheme-relative payload, in probe order. */
export function redirectPayloads(nonce: string): readonly string[] {
  return [`https://${REDIRECT_PROBE_HOST}/${nonce}`, `//${REDIRECT_PROBE_HOST}/${nonce}`];
}

/** Whether a resolved `Location` points at the probe host. */
export function redirectsToProbeHost(location: string | null, base: string): boolean {
  if (location === null) return false;
  const url = URL.parse(location, base);
  return url !== null && url.hostname.toLowerCase() === REDIRECT_PROBE_HOST;
}

// ---------------------------------------------------------------------------------------------
// Verbose errors

/** The value that tends to break naive parsers: both quotes and an encoded `<`. */
export const ERROR_PAYLOAD = `'"<`;
/** A 2 KB value that overflows naive length assumptions. */
export const LONG_ERROR_PAYLOAD = 'A'.repeat(2048);

interface StackPattern {
  readonly label: string;
  readonly pattern: RegExp;
  /** Matches needed (default 1). */
  readonly min?: number;
}

// Every pattern is linear in its input: bounded quantifiers over character classes that cannot
// match the next literal, so a hostile body cannot make a match backtrack (the app under test
// controls the bodies, and `RegExp.exec` blocks the engine).
const STACK_PATTERNS: readonly StackPattern[] = [
  {
    label: 'Node.js stack frames',
    pattern: /\bat [^\s()]{1,200} \([^\n()]{1,300}:\d{1,7}:\d{1,7}\)/g,
    min: 2,
  },
  { label: 'Python traceback', pattern: /Traceback \(most recent call last\)/g },
  { label: 'Java stack frame', pattern: /\.java:\d{1,7}\)/g },
  {
    label: '.NET stack frame',
    pattern: / at [\w.`$<>[\],]{1,200}\([^\n()]{0,300}\) in [^\n]{1,300}?:line \d{1,7}/g,
  },
  { label: 'node_modules path', pattern: /node_modules[\\/]/g },
  {
    label: 'absolute source path with line number',
    pattern:
      /(?:\b[A-Za-z]:[\\/]|(?<![\w.:/])\/(?:home|Users|usr|var|opt|srv|app|src|workspace)\/)[^\s'"()<>:]{0,300}\.(?:[cm]?js|tsx?|py|rb|php|java|cs|go):\d{1,7}/g,
  },
];

/** Characters of a body the heuristics inspect, and of one line of it. */
export const INSPECT_LIMITS = { bodyChars: 64 * 1024, lineChars: 2 * 1024 } as const;

/**
 * The start of a body as the heuristics read it: at most `INSPECT_LIMITS.bodyChars`, every line
 * cut to `INSPECT_LIMITS.lineChars`, so their cost stays bounded whatever the app returns.
 */
export function inspectable(body: string): string {
  const head =
    body.length > INSPECT_LIMITS.bodyChars ? body.slice(0, INSPECT_LIMITS.bodyChars) : body;
  return head
    .split('\n')
    .map((line) =>
      line.length > INSPECT_LIMITS.lineChars ? line.slice(0, INSPECT_LIMITS.lineChars) : line,
    )
    .join('\n');
}

/** The label of the first stack-trace pattern `body` matches, or null. */
export function findStackTrace(body: string): string | null {
  const text = inspectable(body);
  for (const { label, pattern, min = 1 } of STACK_PATTERNS) {
    pattern.lastIndex = 0;
    let count = 0;
    while (pattern.exec(text) !== null) {
      count += 1;
      if (count >= min) return label;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Rate limit

/** Body text that says the login is throttled or challenged. */
export const RATE_LIMIT_TEXT = /too many|rate limit|locked|try again later|captcha/i;

/** Extra delay of the last attempt over the first that counts as throttling. */
export const RATE_LIMIT_DELAY_MS = 2_000;

/** Whether one login response shows a limiting signal (429, `retry-after` or throttling text). */
export function rateLimitSignal(attempt: {
  readonly status: number | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}): string | null {
  if (attempt.status === 429) return 'status 429';
  if (attempt.headers['retry-after'] !== undefined) return 'a retry-after header';
  if (RATE_LIMIT_TEXT.test(inspectable(attempt.text))) return 'a throttling message';
  return null;
}

/** Page text that says a login was rejected. */
export const LOGIN_REJECTED_TEXT =
  /invalid|incorrect|wrong|failed|not (?:match|recogni[sz]ed|found|valid)|unknown (?:user|e-?mail|account)|does not exist|no account/i;

/**
 * Whether one synthetic login attempt was recognisably rejected as a failed authentication: 401
 * or 403; 200, 400 or 422 with a rejection message; or a redirect back to the login route. A 5xx,
 * a missing response or any other outcome is inconclusive.
 */
export function loginRejected(
  attempt: {
    readonly status: number | null;
    readonly headers: Readonly<Record<string, string>>;
    readonly text: string;
  },
  loginUrl: string,
): boolean {
  const { status } = attempt;
  if (status === 401 || status === 403) return true;
  if (status === 200 || status === 400 || status === 422) {
    return LOGIN_REJECTED_TEXT.test(inspectable(attempt.text));
  }
  if (status === null || status < 300 || status >= 400) return false;
  const location = attempt.headers['location'];
  if (location === undefined) return false;
  const target = URL.parse(location, loginUrl);
  const login = URL.parse(loginUrl);
  if (target === null || login === null) return false;
  const trim = (path: string): string => path.replace(/\/+$/, '') || '/';
  return (
    (target.origin === login.origin && trim(target.pathname) === trim(login.pathname)) ||
    /log-?in|sign-?in/i.test(target.pathname)
  );
}
