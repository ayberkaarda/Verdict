/**
 * Development fixture: the security probes of the preview's Deep runs (SPEC §4.6, §9.7; DESIGN.md
 * "Phase 6"). Six probe findings with their recorded HTTP exchanges (redacted, as the engine
 * stores them), and probe summaries for every state the screens show: managed and completed,
 * attach pre-authorised, not authorised, declined, and stopped at the deadline. Never part of the
 * desktop build's runtime.
 */
import type { FindingSummary, ProbeSummary } from '../engine/run-events';
import type { SecurityFindingInfo } from '../ui/security';

const WEB = 'http://localhost:5173';
const API = 'http://localhost:3001';
/** The reused service the managed Deep run asks about while its tests run. */
export const DEMO_REUSED_ADMIN = 'http://localhost:4100';
const IMAGES = 'https://images.northwind.example';

/** Which probe outcome a Deep demo run records. */
export type DemoProbeKind =
  'managed' | 'attach_authorised' | 'not_authorised' | 'declined' | 'deadline';

export const DEMO_PROBE_KINDS: readonly DemoProbeKind[] = [
  'managed',
  'attach_authorised',
  'not_authorised',
  'declined',
  'deadline',
];

/** A recorded exchange, in the engine's stored shape (`ProbeExchange`). */
interface DemoExchange {
  kind: 'probe_exchange';
  probe: string;
  method: 'GET' | 'HEAD' | 'POST';
  url: string;
  status: number | null;
  headers: Record<string, string>;
  bodyExcerpt: string;
  bodyTruncated: boolean;
  durationMs: number;
}

const exchange = (
  probe: string,
  method: DemoExchange['method'],
  url: string,
  status: number,
  headers: Record<string, string>,
  body: string,
  durationMs: number,
): DemoExchange => ({
  kind: 'probe_exchange',
  probe,
  method,
  url,
  status,
  headers,
  bodyExcerpt: body,
  bodyTruncated: false,
  durationMs,
});

const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' };
const HTML_TYPE = { 'content-type': 'text/html; charset=utf-8' };

/** Recorded exchanges by evidence id (`probe-ex:<finding>:<n>`). */
export const DEMO_PROBE_EXCHANGES: Readonly<Record<string, DemoExchange>> = {
  'probe-ex:probe-idor:1': exchange(
    'idor',
    'GET',
    `${WEB}/api/orders/1042`,
    200,
    JSON_TYPE,
    '{\n  "id": 1042,\n  "status": "shipped",\n  "total": "84.20",\n  "items": [],\n  "shippingAddress": "••••••••"\n}',
    9,
  ),
  'probe-ex:probe-idor:2': exchange(
    'idor',
    'GET',
    `${WEB}/api/orders/1043`,
    401,
    JSON_TYPE,
    '{ "error": "unauthorised" }',
    4,
  ),
  'probe-ex:probe-idor:3': exchange(
    'idor',
    'GET',
    `${WEB}/api/orders/1043`,
    200,
    JSON_TYPE,
    // As the engine stores a neighbour's record: structure and ownership proof, never its values.
    JSON.stringify({
      note: 'Structure only: the values of this record belong to another user and are not stored.',
      shape: 'json keys: id, items, shippingAddress, status, total',
      ownerField: null,
      ownership: 'no owner field found',
    }),
    8,
  ),
  'probe-ex:probe-session:1': exchange(
    'auth_bypass',
    'POST',
    `${WEB}/logout`,
    302,
    { location: '/login', 'content-length': '0' },
    '',
    12,
  ),
  'probe-ex:probe-session:2': exchange(
    'auth_bypass',
    'GET',
    `${WEB}/account`,
    200,
    HTML_TYPE,
    '<!doctype html>\n<title>Your account · Northwind</title>\n<h1>Orders and addresses</h1>\n<a href="/logout">Sign out</a>',
    15,
  ),
  'probe-ex:probe-xss:1': exchange(
    'reflected_xss',
    'GET',
    `${WEB}/search?q=vrdct4f1a9c02be71%22%27%3Cvrdct-4f1a9c02be71%3E`,
    200,
    HTML_TYPE,
    '<main class="results">\n  <h1>Results for vrdct4f1a9c02be71"\'<vrdct-4f1a9c02be71></h1>\n  <p>No products match your search.</p>\n</main>',
    11,
  ),
  'probe-ex:probe-redirect:1': exchange(
    'open_redirect',
    'GET',
    `${WEB}/go?next=https%3A%2F%2Fverdict-probe.invalid%2F8c1d2e`,
    302,
    { location: 'https://verdict-probe.invalid/8c1d2e', 'content-length': '0' },
    '',
    3,
  ),
  'probe-ex:probe-errors:1': exchange(
    'verbose_errors',
    'GET',
    `${WEB}/product?id=%27%22%253C`,
    500,
    { 'content-type': 'text/plain; charset=utf-8' },
    "TypeError: Cannot read properties of undefined (reading 'price')\n    at priceOf (/srv/shop/apps/api/src/products.ts:41:18)\n    at getProduct (/srv/shop/apps/api/src/products.ts:63:12)\n    at Layer.handle (/srv/shop/node_modules/express/lib/router/layer.js:95:5)",
    7,
  ),
  'probe-ex:probe-rate:1': exchange(
    'rate_limit',
    'POST',
    `${WEB}/login`,
    401,
    HTML_TYPE,
    '<p class="error">Email or password is incorrect.</p>',
    41,
  ),
  'probe-ex:probe-rate:2': exchange(
    'rate_limit',
    'POST',
    `${WEB}/login`,
    401,
    HTML_TYPE,
    '<p class="error">Email or password is incorrect.</p>',
    39,
  ),
};

type Base = Omit<
  SecurityFindingInfo,
  | 'resultId'
  | 'pageId'
  | 'reproductionSteps'
  | 'patchStatus'
  | 'hasPatch'
  | 'specSlug'
  | 'pageUrl'
  | 'source'
  | 'category'
  | 'files'
>;

function probeFinding(base: Base): SecurityFindingInfo {
  return {
    resultId: null,
    pageId: null,
    reproductionSteps: [],
    patchStatus: 'none',
    hasPatch: false,
    specSlug: null,
    pageUrl: null,
    source: 'probe',
    category: 'security',
    files: [],
    ...base,
  };
}

/** The six probe findings of a managed Deep run, in run order of their probes. */
export const DEMO_PROBE_FINDINGS: readonly SecurityFindingInfo[] = [
  probeFinding({
    id: 'probe-errors',
    severity: 'medium',
    confidence: 0.9,
    title: 'Stack trace in error responses',
    ruleId: 'probe.errors.stack-trace',
    target: `${WEB}/`,
    verification: 'deterministic',
    observations: [
      {
        text: 'A malformed id made /product answer 500 with a Node.js stack trace and absolute file paths.',
        evidenceIds: ['probe-ex:probe-errors:1'],
      },
    ],
    hypothesis:
      'The error handler sends the exception’s stack to the client, naming source files and line numbers.',
    recommendation:
      'Answer unexpected errors with a generic message and an id, and log the stack on the server only. Validate the id before using it.',
  }),
  probeFinding({
    id: 'probe-xss',
    severity: 'high',
    confidence: 0.95,
    title: 'Search term reflected into HTML unescaped',
    ruleId: 'probe.xss.reflected',
    target: `${WEB}/search`,
    verification: 'deterministic',
    observations: [
      {
        text: 'The marker tag sent in q came back as raw markup inside the results heading.',
        evidenceIds: ['probe-ex:probe-xss:1'],
      },
    ],
    hypothesis:
      'The search page writes the q parameter into its HTML without escaping, so a crafted link runs script in the visitor’s session.',
    recommendation:
      'Escape the search term when rendering it (or render it as text), and add a Content-Security-Policy that disallows inline script.',
  }),
  probeFinding({
    id: 'probe-redirect',
    severity: 'medium',
    confidence: 0.95,
    title: 'Redirect parameter accepts any host',
    ruleId: 'probe.redirect.open',
    target: `${WEB}/go`,
    verification: 'deterministic',
    observations: [
      {
        text: '/go answered 302 with a location on verdict-probe.invalid, taken from next. The redirect was read, never followed.',
        evidenceIds: ['probe-ex:probe-redirect:1'],
      },
    ],
    hypothesis: 'The next parameter is used as the redirect location without checking its host.',
    recommendation:
      'Accept only relative paths that start with a single “/” (not “//” or “/\\”), or check the host against a fixed list.',
  }),
  probeFinding({
    id: 'probe-idor',
    severity: 'high',
    confidence: 0.6,
    title: 'Order of another id readable by the test account',
    ruleId: 'probe.idor.id-manipulation',
    target: `${WEB}/api/orders/{id}`,
    verification: 'unverified',
    observations: [
      {
        text: 'The test account’s own order, reached during the run.',
        evidenceIds: ['probe-ex:probe-idor:1'],
      },
      {
        text: 'The neighbouring id without a session: refused with 401.',
        evidenceIds: ['probe-ex:probe-idor:2'],
      },
      {
        text: 'The neighbouring id with the test account’s session: 200 with the same JSON keys.',
        evidenceIds: ['probe-ex:probe-idor:3'],
      },
    ],
    hypothesis:
      'Order 1043 answered the test account with 200 and the same JSON keys as its own order 1042, while the anonymous request was refused. Neither response names an owner, so Verdict cannot tell whether 1043 belongs to someone else. Shown for review, not scored.',
    recommendation:
      'Check on the server that the signed-in user owns the order before returning it, and answer 404 when they do not. Returning the owner’s id lets the next run verify the fix.',
  }),
  probeFinding({
    id: 'probe-session',
    severity: 'high',
    confidence: 0.9,
    title: 'Session still valid after logout',
    ruleId: 'probe.auth.session-after-logout',
    target: `${WEB}/logout`,
    verification: 'deterministic',
    observations: [
      {
        text: 'Logout through the app’s own form answered 302 to /login.',
        evidenceIds: ['probe-ex:probe-session:1'],
      },
      {
        text: 'The cookie captured before logout, replayed afterwards: /account still answered 200 with the signed-in page.',
        evidenceIds: ['probe-ex:probe-session:2'],
      },
    ],
    hypothesis:
      'Logout clears the cookie in the browser but leaves the session valid on the server, so a copied cookie keeps working.',
    recommendation:
      'Delete or invalidate the server-side session on logout, not just the cookie, and rotate the session id on sign-in.',
  }),
  probeFinding({
    id: 'probe-rate',
    severity: 'medium',
    confidence: 0.8,
    title: 'No limit on failed logins',
    ruleId: 'probe.auth.no-rate-limit',
    target: `${WEB}/login`,
    verification: 'deterministic',
    observations: [
      {
        text: 'Attempt 1 of the synthetic user: 401, no retry-after.',
        evidenceIds: ['probe-ex:probe-rate:1'],
      },
      {
        text: 'Attempt 20: the same 401 with no delay, no 429, no retry-after and no lockout message.',
        evidenceIds: ['probe-ex:probe-rate:2'],
      },
    ],
    hypothesis:
      'Twenty failed logins for one synthetic user in a row met no limit, so passwords can be guessed at full speed.',
    recommendation:
      'Limit failed logins per account and per address (for example 5 per minute), answer 429 with retry-after, and log the attempts.',
  }),
];

const BY_ID = new Map(DEMO_PROBE_FINDINGS.map((finding) => [finding.id, finding]));

export function demoProbeInfo(id: string): SecurityFindingInfo | undefined {
  return BY_ID.get(id);
}

/** The finding event the engine sends for a probe finding. */
export function probeEvent(finding: SecurityFindingInfo): FindingSummary {
  return {
    id: finding.id,
    source: 'probe',
    category: 'security',
    severity: finding.severity,
    confidence: finding.confidence,
    title: finding.title,
    target: finding.target,
    location: 'unknown',
    patchStatus: 'none',
    resultId: null,
    ruleId: finding.ruleId,
    verification: finding.verification ?? null,
  };
}

/** The probe findings a demo run reports: none without authorisation, four at the deadline. */
export function demoProbeFindings(kind: DemoProbeKind): SecurityFindingInfo[] {
  switch (kind) {
    case 'managed':
    case 'attach_authorised':
      return [...DEMO_PROBE_FINDINGS];
    case 'deadline':
      return DEMO_PROBE_FINDINGS.slice(0, 4);
    case 'not_authorised':
    case 'declined':
      return [];
  }
}

const COMPLETED: ProbeSummary['probes'] = [
  { id: 'verbose_errors', status: 'completed', requests: 12, findings: 1 },
  { id: 'reflected_xss', status: 'completed', requests: 9, findings: 1 },
  { id: 'open_redirect', status: 'completed', requests: 4, findings: 1 },
  { id: 'idor', status: 'completed', requests: 14, findings: 1 },
  { id: 'auth_bypass', status: 'completed', requests: 11, findings: 1 },
  { id: 'rate_limit', status: 'completed', requests: 20, findings: 1 },
];

const total = (probes: ProbeSummary['probes']) =>
  probes.reduce((sum, probe) => sum + probe.requests, 0);

/**
 * The probe summary of a demo run. `admin` is how the reused admin service's question ended
 * (managed runs only); the demo backend passes the user's answer.
 */
export function demoProbeSummary(
  kind: DemoProbeKind,
  admin: 'answered' | 'declined' | 'not_answered' = 'not_answered',
): ProbeSummary {
  const images = { origin: IMAGES, status: 'non_loopback' as const };
  switch (kind) {
    case 'managed':
      return {
        status: 'completed',
        origins: [
          { origin: WEB, status: 'managed' },
          { origin: API, status: 'managed' },
          { origin: DEMO_REUSED_ADMIN, status: admin },
          images,
        ],
        probes: COMPLETED,
        requests: total(COMPLETED),
      };
    case 'attach_authorised':
      return {
        status: 'completed',
        origins: [{ origin: WEB, status: 'pre_authorised' }, images],
        probes: COMPLETED,
        requests: total(COMPLETED),
      };
    case 'not_authorised':
    case 'declined':
      return {
        status: 'not_run',
        reason: 'not_authorised',
        origins: [
          { origin: WEB, status: kind === 'declined' ? 'declined' : 'not_answered' },
          images,
        ],
        probes: [],
        requests: 0,
      };
    case 'deadline': {
      const probes: ProbeSummary['probes'] = [
        { id: 'verbose_errors', status: 'completed', requests: 12, findings: 1 },
        { id: 'reflected_xss', status: 'completed', requests: 9, findings: 1 },
        { id: 'open_redirect', status: 'completed', requests: 4, findings: 1 },
        { id: 'idor', status: 'completed', requests: 14, findings: 1 },
        { id: 'auth_bypass', status: 'incomplete', reason: 'deadline', requests: 2, findings: 0 },
        { id: 'rate_limit', status: 'not_run', reason: 'deadline', requests: 0, findings: 0 },
      ];
      return {
        status: 'incomplete',
        reason: 'deadline',
        origins: [{ origin: WEB, status: 'managed' }, { origin: API, status: 'managed' }, images],
        probes,
        requests: total(probes),
      };
    }
  }
}

/** Whether the run has an in-run question for the reused admin service. */
export function demoAsksAdmin(kind: DemoProbeKind): boolean {
  return kind === 'managed';
}

/** The authorisation request the managed demo run sends for its reused admin service. */
export function demoAdminRequest(answerByMs: number) {
  return {
    origin: DEMO_REUSED_ADMIN,
    kind: 'reused' as const,
    probes: [
      { id: 'verbose_errors' as const, title: 'Verbose errors', maxRequests: 12 },
      { id: 'reflected_xss' as const, title: 'Reflected XSS', maxRequests: 16 },
      { id: 'open_redirect' as const, title: 'Open redirect', maxRequests: 16 },
      { id: 'idor' as const, title: 'ID manipulation', maxRequests: 24 },
      { id: 'auth_bypass' as const, title: 'Session after logout', maxRequests: 24 },
      { id: 'rate_limit' as const, title: 'Login rate limit', maxRequests: 21 },
    ],
    methods: ['GET' as const, 'HEAD' as const, 'POST' as const],
    loginAttempts: 20,
    answerByMs,
  };
}

/** The probe kind of a Deep run the demo backend starts. */
export function demoProbeKindFor(
  target: { kind: 'managed' | 'attach' },
  probeOrigins: readonly string[] | undefined,
): DemoProbeKind {
  if (target.kind === 'managed') {
    return 'managed';
  }
  return probeOrigins !== undefined && probeOrigins.length > 0 ? 'attach_authorised' : 'declined';
}
