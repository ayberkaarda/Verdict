/**
 * Development fixture: the scanner side of the preview's northwind-shop runs (SPEC §4.7, §6, §7;
 * DESIGN.md "Phase 5"). Eight security findings (deterministic, LLM-verified, unverified and
 * rejected), three dependency advisories, and scanner summaries for every audit state. Secret
 * values are masked, as the engine stores them. Never part of the desktop build's runtime.
 */
import type { AuditSummary, ScannerSummary } from '../engine/audit-types';
import type { FindingSummary } from '../engine/run-events';
import type { SecurityFindingInfo } from '../ui/security';

const WEB = 'http://localhost:5173';

/** Which dependency audit outcome a demo run reports. */
export type DemoAuditKind = 'ran' | 'no_consent' | 'registry_changed' | 'attach' | 'failed';

export const DEMO_AUDIT_KINDS: readonly DemoAuditKind[] = [
  'ran',
  'no_consent',
  'registry_changed',
  'attach',
  'failed',
];

export interface DemoScanner {
  audit: DemoAuditKind;
  /** The scan ran out of its share of the budget: security is n/a, findings are listed. */
  incomplete?: boolean | undefined;
}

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
>;

function info(base: Base): SecurityFindingInfo {
  return {
    resultId: null,
    pageId: null,
    reproductionSteps: [],
    patchStatus: 'none',
    hasPatch: false,
    specSlug: null,
    pageUrl: null,
    source: 'scanner',
    category: 'security',
    ...base,
  };
}

const HEADER_ROWS = (flagged: string) =>
  [
    { name: 'Content-Security-Policy', state: 'missing' as const },
    { name: 'X-Content-Type-Options', state: 'missing' as const },
    { name: 'X-Frame-Options', state: 'present' as const, value: 'SAMEORIGIN' },
    { name: 'Referrer-Policy', state: 'missing' as const },
    { name: 'Strict-Transport-Security', state: 'not_checked' as const },
  ].map((row) => ({ ...row, flagged: row.name === flagged }));

const REQUEST = `GET ${WEB}/ → 200 text/html`;

/** The eight scanner findings of a Standard run, in reported order. */
export const DEMO_SECURITY_FINDINGS: readonly SecurityFindingInfo[] = [
  info({
    id: 'sec-stripe-key',
    severity: 'critical',
    confidence: 0.97,
    title: 'Hardcoded Stripe secret key',
    ruleId: 'secrets.provider-token',
    target: 'apps/api/src/payments/stripe.ts',
    files: ['apps/api/src/payments/stripe.ts:12:23'],
    verification: 'deterministic',
    observations: [
      {
        text: 'line 12: Stripe live secret key (32 chars) assigned to STRIPE_KEY',
        evidenceIds: ['source:apps/api/src/payments/stripe.ts:12'],
      },
    ],
    hypothesis: 'A live secret key is committed with the source.',
    recommendation:
      'Rotate the key in the Stripe dashboard now, then read it from the environment. Anyone with the repository can charge the account until it is rotated.',
    fix: 'const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? "");',
    excerpt: {
      startLine: 9,
      flaggedLine: 12,
      lines: [
        "import Stripe from 'stripe';",
        '',
        '// TODO: move to env before launch',
        "const STRIPE_KEY = 'sk_live_51H••••Qx3f';",
        '',
        'export const stripe = new Stripe(STRIPE_KEY, {',
        "  apiVersion: '2024-06-20',",
      ],
    },
  }),
  info({
    id: 'sec-sql-search',
    severity: 'high',
    confidence: 0.91,
    scannerConfidence: 0.74,
    title: 'SQL query built by string concatenation',
    ruleId: 'sql.string-concat',
    target: 'apps/api/src/orders/search.ts',
    files: ['apps/api/src/orders/search.ts:48:7'],
    verification: 'llm_confirmed',
    verifiedBy: { model: 'claude-sonnet-4-5', contextLines: 61 },
    rationale:
      'Confirmed. status comes from req.query through buildFilter() on line 46, is joined into the SQL text on line 48 and goes straight to db.query(). No validation sits on that path.',
    observations: [{ text: 'line 48', evidenceIds: ['source:apps/api/src/orders/search.ts:48'] }],
    hypothesis: 'Request input is concatenated into SQL text.',
    recommendation:
      'Pass the value as a bound parameter so the driver escapes it. Keep the allowed statuses in a fixed list and reject anything else.',
    fix: "const rows = await db.query(\n  'SELECT * FROM orders WHERE status = $1',\n  [status],\n);",
    excerpt: {
      startLine: 45,
      flaggedLine: 48,
      lines: [
        'export async function searchOrders(req: Request) {',
        '  const { status } = buildFilter(req.query);',
        '  const sql = "SELECT * FROM orders WHERE status = \'"',
        '    + status + "\'";',
        '  const rows = await db.query(sql);',
        '  return rows.map(toOrderDto);',
        '}',
      ],
    },
  }),
  info({
    id: 'sec-exec-export',
    severity: 'high',
    confidence: 0.71,
    title: 'child_process.exec with a non-literal command',
    ruleId: 'exec.child-process-non-literal',
    target: 'apps/api/src/admin/export.ts',
    files: ['apps/api/src/admin/export.ts:31:5'],
    verification: 'unverified',
    observations: [{ text: 'line 31', evidenceIds: ['source:apps/api/src/admin/export.ts:31'] }],
    hypothesis: 'A shell command is assembled from a variable.',
    recommendation:
      'Use execFile with a fixed program and an argument array, so no shell parses the input.',
    fix: "await execFile('pg_dump', ['--table', table, '--file', out]);",
    excerpt: {
      startLine: 28,
      flaggedLine: 31,
      lines: [
        'export async function exportTable(table: string) {',
        '  const out = join(EXPORT_DIR, `${table}.sql`);',
        '  // pg_dump is on PATH in the admin container',
        '    exec(`pg_dump --table ${table} > ${out}`);',
        '  return out;',
        '}',
      ],
    },
  }),
  info({
    id: 'sec-header-csp',
    severity: 'medium',
    confidence: 1,
    title: 'Content-Security-Policy header missing',
    ruleId: 'headers.missing-csp',
    target: `${WEB}/`,
    files: [],
    verification: 'deterministic',
    observations: [
      {
        text: 'missing on 5 pages: /, /products, /cart, /checkout, /journal',
        evidenceIds: [`url:${WEB}/`],
      },
    ],
    hypothesis: 'The document responses carry no Content-Security-Policy.',
    recommendation:
      'Send a Content-Security-Policy from the server that renders the app. Start with default-src self and widen it only for origins the app needs.',
    fix: "res.setHeader('Content-Security-Policy', \"default-src 'self'\");",
    responseHeaders: { request: REQUEST, rows: HEADER_ROWS('Content-Security-Policy') },
  }),
  info({
    id: 'sec-xss-description',
    severity: 'medium',
    confidence: 0.64,
    title: 'dangerouslySetInnerHTML with a non-literal value',
    ruleId: 'xss.dangerously-set-inner-html',
    target: 'apps/web/src/components/ProductDescription.tsx',
    files: ['apps/web/src/components/ProductDescription.tsx:19:9'],
    verification: 'unverified',
    observations: [
      {
        text: 'line 19',
        evidenceIds: ['source:apps/web/src/components/ProductDescription.tsx:19'],
      },
    ],
    hypothesis: 'HTML from the product API is rendered without sanitising.',
    recommendation: 'Sanitise the HTML before rendering it, or render the description as text.',
    fix: '<div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(product.html) }} />',
    excerpt: {
      startLine: 16,
      flaggedLine: 19,
      lines: [
        '  return (',
        '    <section className="description">',
        '      <h2>{product.name}</h2>',
        '      <div dangerouslySetInnerHTML={{ __html: product.html }} />',
        '    </section>',
        '  );',
      ],
    },
  }),
  info({
    id: 'sec-eval-template',
    severity: 'medium',
    confidence: 0.12,
    scannerConfidence: 0.58,
    title: 'new Function with a non-literal body',
    ruleId: 'code.eval-non-literal',
    target: 'apps/web/src/lib/template.ts',
    files: ['apps/web/src/lib/template.ts:14:18'],
    verification: 'llm_rejected',
    verifiedBy: { model: 'claude-sonnet-4-5', contextLines: 52 },
    rationale:
      'Not exploitable. The body comes from TEMPLATES, a constant map keyed by a closed union, and no request data reaches it.',
    observations: [{ text: 'line 14', evidenceIds: ['source:apps/web/src/lib/template.ts:14'] }],
    hypothesis: 'Code is compiled from a string at runtime.',
    recommendation:
      'Kept for review. If the templates ever come from outside the bundle, replace new Function with a template engine that does not evaluate code.',
    excerpt: {
      startLine: 11,
      flaggedLine: 14,
      lines: [
        'const cache = new Map<TemplateName, Render>();',
        'export function compile(name: TemplateName): Render {',
        '  const body = TEMPLATES[name];',
        "  const render = new Function('data', body) as Render;",
        '  cache.set(name, render);',
        '  return render;',
      ],
    },
  }),
  info({
    id: 'sec-header-nosniff',
    severity: 'low',
    confidence: 1,
    title: 'X-Content-Type-Options header missing',
    ruleId: 'headers.missing-x-content-type-options',
    target: `${WEB}/`,
    files: [],
    verification: 'deterministic',
    observations: [{ text: 'missing on 5 pages', evidenceIds: [`url:${WEB}/`] }],
    hypothesis: 'Browsers may sniff content types of responses.',
    recommendation: 'Send X-Content-Type-Options: nosniff on every response.',
    fix: "res.setHeader('X-Content-Type-Options', 'nosniff');",
    responseHeaders: { request: REQUEST, rows: HEADER_ROWS('X-Content-Type-Options') },
  }),
  info({
    id: 'sec-header-referrer',
    severity: 'low',
    confidence: 1,
    title: 'Referrer-Policy header missing',
    ruleId: 'headers.missing-referrer-policy',
    target: `${WEB}/`,
    files: [],
    verification: 'deterministic',
    observations: [{ text: 'missing on 5 pages', evidenceIds: [`url:${WEB}/`] }],
    hypothesis: 'Full URLs may leak to other sites in the Referer header.',
    recommendation: 'Send Referrer-Policy: strict-origin-when-cross-origin.',
    fix: "res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');",
    responseHeaders: { request: REQUEST, rows: HEADER_ROWS('Referrer-Policy') },
  }),
];

/** Dependency advisories of a run whose audit ran (deterministic, counted). */
export const DEMO_ADVISORIES: readonly SecurityFindingInfo[] = [
  info({
    id: 'sec-adv-lodash',
    severity: 'high',
    confidence: 1,
    title: 'Command injection in lodash template',
    ruleId: 'deps.advisory:GHSA-35jh-r3h4-6jhm',
    target: 'lodash',
    files: ['pnpm-lock.yaml'],
    verification: 'deterministic',
    observations: [{ text: 'lodash@4.17.20 via apps/web', evidenceIds: [] }],
    hypothesis: 'A dependency version has a published advisory.',
    recommendation: 'Upgrade lodash to 4.17.21 or later.',
    fixedIn: '4.17.21',
  }),
  info({
    id: 'sec-adv-semver',
    severity: 'medium',
    confidence: 1,
    title: 'Regular expression denial of service in semver',
    ruleId: 'deps.advisory:GHSA-c2qf-rxjj-qqgw',
    target: 'semver',
    files: ['pnpm-lock.yaml'],
    verification: 'deterministic',
    observations: [{ text: 'semver@7.5.1 via packages/db', evidenceIds: [] }],
    hypothesis: 'A dependency version has a published advisory.',
    recommendation: 'Upgrade semver to 7.5.2 or later.',
    fixedIn: '7.5.2',
  }),
  info({
    id: 'sec-adv-cookie',
    severity: 'low',
    confidence: 1,
    title: 'cookie accepts out-of-bounds characters in name, path and domain',
    ruleId: 'deps.advisory:GHSA-pxg6-pf52-xh8x',
    target: 'cookie',
    files: ['pnpm-lock.yaml'],
    verification: 'deterministic',
    observations: [{ text: 'cookie@0.6.0 via express', evidenceIds: [] }],
    hypothesis: 'A dependency version has a published advisory.',
    recommendation: 'Upgrade cookie to 0.7.0 or later.',
    fixedIn: '0.7.0',
  }),
];

const ALL = new Map(
  [...DEMO_SECURITY_FINDINGS, ...DEMO_ADVISORIES].map((finding) => [finding.id, finding]),
);

/** The stored finding behind a demo security finding id. */
export function demoSecurityInfo(id: string): SecurityFindingInfo | undefined {
  return ALL.get(id);
}

/** The finding event the engine sends for a stored finding. */
export function securityEvent(finding: SecurityFindingInfo): FindingSummary {
  return {
    id: finding.id,
    source: 'scanner',
    category: 'security',
    severity: finding.severity,
    confidence: finding.confidence,
    title: finding.title,
    target: finding.target,
    location: finding.files[0] ?? 'unknown',
    patchStatus: 'none',
    resultId: null,
    ruleId: finding.ruleId,
    verification: finding.verification ?? null,
  };
}

/** The findings a demo scan reports: four of them when it did not complete. */
export function demoScanFindings(scanner: DemoScanner): SecurityFindingInfo[] {
  const sast =
    scanner.incomplete === true ? DEMO_SECURITY_FINDINGS.slice(0, 4) : [...DEMO_SECURITY_FINDINGS];
  return scanner.audit === 'ran' ? [...sast, ...DEMO_ADVISORIES] : sast;
}

function auditSummary(kind: DemoAuditKind): AuditSummary {
  const registryOrigin = 'https://registry.npmjs.org';
  switch (kind) {
    case 'ran':
      return {
        status: 'completed',
        packageManager: 'pnpm',
        registryOrigin,
        advisories: DEMO_ADVISORIES.length,
      };
    case 'no_consent':
      return { status: 'not_run', reason: 'no_consent', packageManager: 'pnpm' };
    case 'registry_changed':
      return {
        status: 'not_run',
        reason: 'registry_changed',
        packageManager: 'pnpm',
        registryOrigin,
      };
    case 'attach':
      return { status: 'not_run', reason: 'no_project_folder' };
    case 'failed':
      return {
        status: 'failed',
        packageManager: 'pnpm',
        registryOrigin,
        message: 'exited with code 1 (ETIMEDOUT registry.npmjs.org)',
      };
  }
}

/** The scanner summary of a demo run. */
export function demoScannerSummary(scanner: DemoScanner): ScannerSummary {
  const findings = demoScanFindings(scanner);
  const count = (verification: string) =>
    findings.filter((finding) => finding.verification === verification).length;
  const incomplete = scanner.incomplete === true;
  return {
    status: incomplete ? 'incomplete' : 'completed',
    ...(incomplete ? { reason: 'deadline' as const } : {}),
    sast: {
      status: incomplete ? 'incomplete' : 'completed',
      filesScanned: incomplete ? 171 : 214,
      filesSkipped: 3,
    },
    headers: {
      status: incomplete ? 'not_run' : 'completed',
      ...(incomplete ? { reason: 'deadline' as const } : {}),
    },
    verification: {
      confirmed: count('llm_confirmed'),
      rejected: count('llm_rejected'),
      unverified: count('unverified'),
    },
    audit: auditSummary(scanner.audit),
  };
}

/** The scanner summary of a Quick run: SCANNING does not run. */
export const QUICK_SCANNER: ScannerSummary = {
  status: 'not_run',
  reason: 'quick_mode',
  sast: { status: 'not_run', reason: 'quick_mode', filesScanned: 0, filesSkipped: 0 },
  headers: { status: 'not_run', reason: 'quick_mode' },
  verification: { confirmed: 0, rejected: 0, unverified: 0 },
  audit: { status: 'not_run', reason: 'quick_mode' },
};

const PENALTY = { critical: 0.4, high: 0.2, medium: 0.05, low: 0.01 } as const;

/** The security sub-score of a completed demo scan (SPEC §7), or null when it is n/a. */
export function demoSecurityScore(scanner: DemoScanner): number | null {
  if (scanner.incomplete === true) {
    return null;
  }
  const seen = new Set<string>();
  let penalty = 0;
  for (const finding of demoScanFindings(scanner)) {
    const counted =
      finding.verification === 'deterministic' ||
      (finding.verification === 'llm_confirmed' && finding.confidence >= 0.8);
    const key = `${finding.ruleId ?? ''}|${finding.target ?? ''}`;
    if (counted && !seen.has(key)) {
      seen.add(key);
      penalty += PENALTY[finding.severity];
    }
  }
  return Math.round((1 - Math.min(1, penalty)) * 10_000) / 10_000;
}
