// Response-header rules over the crawled main documents (SPEC §4.7): missing CSP,
// X-Content-Type-Options, frame protection, Referrer-Policy, HSTS (https only) and observed
// wildcard CORS with credentials. Pure: it reads the snapshots the crawler captured.
import type { Severity } from '@verdict/shared';
import {
  MAX_CANDIDATE_OCCURRENCES,
  type HeaderPageInput,
  type HeaderScanResult,
  type ScanCandidate,
  type ScanObservation,
  type SecurityHeaderSnapshot,
} from './types.js';

interface MissingRule {
  readonly ruleId: string;
  readonly severity: Severity;
  readonly title: string;
  readonly hypothesis: string;
  readonly recommendation: string;
  readonly httpsOnly: boolean;
  /** True when the snapshot lacks the protection. */
  readonly missing: (headers: SecurityHeaderSnapshot) => boolean;
}

const MAX_URL_TEXT = 200;

function absent(value: string | null): boolean {
  return value === null || value.trim() === '';
}

/** Only DENY and SAMEORIGIN restrict framing; other values (ALLOWALL, ALLOW-FROM) are ignored. */
function effectiveFrameOptions(value: string | null): boolean {
  if (value === null) return false;
  const values = value.split(',').map((part) => part.trim().toUpperCase());
  return values.every((part) => part === 'DENY' || part === 'SAMEORIGIN');
}

const MISSING_RULES: readonly MissingRule[] = [
  {
    ruleId: 'headers.missing-csp',
    severity: 'medium',
    title: 'Content-Security-Policy header is missing',
    hypothesis:
      'Without a Content-Security-Policy the browser applies no restriction on where scripts and other resources may load from, so an injected script runs unchecked.',
    recommendation:
      'Send a Content-Security-Policy header with a restrictive default-src and add sources only as needed.',
    httpsOnly: false,
    missing: (h) => absent(h.contentSecurityPolicy),
  },
  {
    ruleId: 'headers.missing-x-content-type-options',
    severity: 'low',
    title: 'X-Content-Type-Options header is missing',
    hypothesis:
      'Without X-Content-Type-Options: nosniff the browser may guess a response type and execute content served with the wrong MIME type.',
    recommendation: 'Send X-Content-Type-Options: nosniff on every response.',
    httpsOnly: false,
    missing: (h) => absent(h.xContentTypeOptions),
  },
  {
    ruleId: 'headers.missing-frame-protection',
    severity: 'low',
    title: 'Clickjacking protection is missing',
    hypothesis:
      'Neither a restrictive CSP frame-ancestors directive nor a valid X-Frame-Options (DENY or SAMEORIGIN) is set, so other sites can embed the page in a frame and trick users into clicking.',
    recommendation:
      "Send Content-Security-Policy: frame-ancestors 'self' (or X-Frame-Options: SAMEORIGIN).",
    httpsOnly: false,
    // `frameAncestors` was decided on the full CSP (true only for a restrictive directive,
    // before the snapshot value was capped); the crawler nulls X-Frame-Options when a
    // permissive CSP directive overrides it.
    missing: (h) => !h.frameAncestors && !effectiveFrameOptions(h.xFrameOptions),
  },
  {
    ruleId: 'headers.missing-referrer-policy',
    severity: 'low',
    title: 'Referrer-Policy header is missing',
    hypothesis:
      'Without a Referrer-Policy the browser default decides how much of the page URL is sent to other sites, which can leak paths and query strings.',
    recommendation: 'Send Referrer-Policy: strict-origin-when-cross-origin (or stricter).',
    httpsOnly: false,
    missing: (h) => absent(h.referrerPolicy),
  },
  {
    ruleId: 'headers.missing-hsts',
    severity: 'low',
    title: 'Strict-Transport-Security header is missing',
    hypothesis:
      'Without HSTS a browser may first contact the site over plain HTTP, which allows downgrade and interception attacks.',
    recommendation: 'Send Strict-Transport-Security: max-age=31536000; includeSubDomains.',
    httpsOnly: true,
    missing: (h) => absent(h.strictTransportSecurity),
  },
];

function parseUrl(url: string): URL | null {
  return URL.canParse(url) ? new URL(url) : null;
}

function pageObservation(url: string, text: string): ScanObservation {
  return { text: text.slice(0, 300), evidenceIds: [`url:${url}`] };
}

function shortUrl(url: string): string {
  return url.length > MAX_URL_TEXT ? `${url.slice(0, MAX_URL_TEXT)}...` : url;
}

/** Checks every 2xx page with captured headers; one candidate per (rule, origin). */
export function scanSecurityHeaders(pages: readonly HeaderPageInput[]): HeaderScanResult {
  const checked: { url: URL; href: string; headers: SecurityHeaderSnapshot }[] = [];
  for (const page of pages) {
    if (page.status === null || page.status < 200 || page.status > 299) continue;
    if (page.documentHeaders === undefined || page.documentHeaders === null) continue;
    // The structural target, not the redacted URL: a value redacted as a whole (an `.env` entry
    // equal to the origin) would otherwise make the page unparsable and skip it.
    const url = parseUrl(page.documentTarget ?? page.url);
    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) continue;
    checked.push({ url, href: page.url, headers: page.documentHeaders });
  }

  const origins: string[] = [];
  for (const { url } of checked) if (!origins.includes(url.origin)) origins.push(url.origin);

  const candidates: ScanCandidate[] = [];
  for (const origin of origins) {
    const onOrigin = checked.filter((entry) => entry.url.origin === origin);
    const https = origin.startsWith('https:');
    for (const rule of MISSING_RULES) {
      if (rule.httpsOnly && !https) continue;
      const affected = onOrigin.filter((entry) => rule.missing(entry.headers));
      if (affected.length === 0) continue;
      candidates.push({
        kind: 'headers',
        ruleId: rule.ruleId,
        target: `${origin}/`,
        severity: rule.severity,
        confidence: 1,
        verification: 'deterministic',
        title: rule.title,
        hypothesis: rule.hypothesis,
        recommendation: rule.recommendation,
        observations: affected
          .slice(0, MAX_CANDIDATE_OCCURRENCES)
          .map((entry) =>
            pageObservation(
              entry.href,
              `${rule.title} on ${shortUrl(entry.href)} (${String(affected.length)} page${affected.length === 1 ? '' : 's'} on this origin).`,
            ),
          ),
        locations: [],
      });
    }
  }

  const seenCors = new Set<string>();
  for (const { url, href, headers } of checked) {
    if (headers.accessControlAllowOrigin?.trim() !== '*') continue;
    if (headers.accessControlAllowCredentials?.trim().toLowerCase() !== 'true') continue;
    const target = `${url.origin}${url.pathname}`;
    if (seenCors.has(target)) continue;
    seenCors.add(target);
    candidates.push({
      kind: 'headers',
      ruleId: 'cors.wildcard-with-credentials',
      target,
      severity: 'high',
      confidence: 1,
      verification: 'deterministic',
      title: 'Response allows any origin together with credentials',
      hypothesis:
        'The response sends Access-Control-Allow-Origin: * and Access-Control-Allow-Credentials: true, a combination that signals a broken CORS policy and may expose authenticated data to other sites.',
      recommendation:
        'Reply with an explicit allowed origin from an allowlist, or drop Access-Control-Allow-Credentials.',
      observations: [
        pageObservation(
          href,
          `${shortUrl(href)} responded with Access-Control-Allow-Origin: * and Access-Control-Allow-Credentials: true.`,
        ),
      ],
      locations: [],
    });
  }

  return { status: 'completed', candidates, pagesChecked: checked.length };
}
