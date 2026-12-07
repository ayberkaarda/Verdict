import { describe, expect, it } from 'vitest';
import { scanSecurityHeaders } from '../../src/scanner/headers.js';
import type { HeaderPageInput, SecurityHeaderSnapshot } from '../../src/scanner/types.js';

const NONE: SecurityHeaderSnapshot = {
  contentSecurityPolicy: null,
  frameAncestors: false,
  xFrameOptions: null,
  xContentTypeOptions: null,
  strictTransportSecurity: null,
  referrerPolicy: null,
  accessControlAllowOrigin: null,
  accessControlAllowCredentials: null,
};

function page(
  url: string,
  headers: Partial<SecurityHeaderSnapshot> | null,
  status: number | null = 200,
): HeaderPageInput {
  return { url, status, documentHeaders: headers === null ? null : { ...NONE, ...headers } };
}

const rules = (pages: HeaderPageInput[]): string[] =>
  scanSecurityHeaders(pages)
    .candidates.map((c) => c.ruleId)
    .sort();

describe('scanSecurityHeaders', () => {
  it('reports every missing header once per origin', () => {
    const result = scanSecurityHeaders([page('https://a.test/', {}), page('https://a.test/x', {})]);
    expect(result.status).toBe('completed');
    expect(result.pagesChecked).toBe(2);
    expect(result.candidates.map((c) => c.ruleId).sort()).toEqual([
      'headers.missing-csp',
      'headers.missing-frame-protection',
      'headers.missing-hsts',
      'headers.missing-referrer-policy',
      'headers.missing-x-content-type-options',
    ]);
    const csp = result.candidates.find((c) => c.ruleId === 'headers.missing-csp');
    expect(csp).toMatchObject({
      target: 'https://a.test/',
      severity: 'medium',
      confidence: 1,
      verification: 'deterministic',
      kind: 'headers',
    });
    expect(csp?.observations).toHaveLength(2);
    expect(csp?.observations[0]?.evidenceIds).toEqual(['url:https://a.test/']);
    for (const c of result.candidates.filter((x) => x.ruleId !== 'headers.missing-csp')) {
      expect(c.severity).toBe('low');
    }
  });

  it('skips HSTS on http origins', () => {
    expect(rules([page('http://127.0.0.1:3000/', {})])).not.toContain('headers.missing-hsts');
  });

  it('accepts frame-ancestors or X-Frame-Options as frame protection', () => {
    const full = {
      contentSecurityPolicy: "default-src 'self'; Frame-Ancestors 'none'",
      frameAncestors: true,
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'no-referrer',
      strictTransportSecurity: 'max-age=1',
    };
    expect(rules([page('https://a.test/', full)])).toEqual([]);
    expect(
      rules([
        page('https://a.test/', {
          ...full,
          contentSecurityPolicy: "default-src 'self'",
          frameAncestors: false,
          xFrameOptions: 'DENY',
        }),
      ]),
    ).toEqual([]);
    expect(
      rules([
        page('https://a.test/', {
          ...full,
          contentSecurityPolicy: "default-src 'self'",
          frameAncestors: false,
        }),
      ]),
    ).toEqual(['headers.missing-frame-protection']);
  });

  it('rejects invalid X-Frame-Options values and accepts DENY or SAMEORIGIN in any case', () => {
    const base = {
      contentSecurityPolicy: "default-src 'self'",
      frameAncestors: false,
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'no-referrer',
      strictTransportSecurity: 'max-age=1',
    };
    for (const value of ['ALLOWALL', 'ALLOW-FROM https://x.test', 'yes', 'DENY, ALLOWALL']) {
      expect(rules([page('https://a.test/', { ...base, xFrameOptions: value })])).toEqual([
        'headers.missing-frame-protection',
      ]);
    }
    for (const value of ['deny', ' SameOrigin ', 'SAMEORIGIN, SAMEORIGIN']) {
      expect(rules([page('https://a.test/', { ...base, xFrameOptions: value })])).toEqual([]);
    }
  });

  it('trusts the frame-ancestors flag over the capped CSP text', () => {
    const base = {
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'no-referrer',
      strictTransportSecurity: 'max-age=1',
    };
    // The directive was past the cap: the text lacks it, the flag still protects.
    const capped = `default-src ${'a'.repeat(499)}`;
    expect(
      rules([
        page('https://a.test/', { ...base, contentSecurityPolicy: capped, frameAncestors: true }),
      ]),
    ).toEqual([]);
  });

  it('skips non-2xx pages and pages without headers', () => {
    const result = scanSecurityHeaders([
      page('https://a.test/404', {}, 404),
      page('https://a.test/redir', {}, 302),
      page('https://a.test/none', {}, null),
      page('https://a.test/nohdr', null),
      { url: 'https://a.test/absent', status: 200 },
    ]);
    expect(result).toEqual({ status: 'completed', candidates: [], pagesChecked: 0 });
  });

  it('reports a page only for the headers it lacks and groups by origin', () => {
    const result = scanSecurityHeaders([
      page('https://a.test/', { xContentTypeOptions: 'nosniff' }),
      page('https://a.test/b', {}),
      page('https://b.test/', {}),
    ]);
    const nosniff = result.candidates.filter(
      (c) => c.ruleId === 'headers.missing-x-content-type-options',
    );
    expect(nosniff.map((c) => c.target)).toEqual(['https://a.test/', 'https://b.test/']);
    expect(nosniff[0]?.observations).toHaveLength(1);
  });

  it('names at most 8 pages', () => {
    const pages = Array.from({ length: 12 }, (_, i) => page(`https://a.test/p${String(i)}`, {}));
    const csp = scanSecurityHeaders(pages).candidates.find(
      (c) => c.ruleId === 'headers.missing-csp',
    );
    expect(csp?.observations).toHaveLength(8);
    expect(csp?.observations[0]?.text).toContain('12 pages');
  });

  it('flags wildcard CORS with credentials per response', () => {
    const cors = { accessControlAllowOrigin: '*', accessControlAllowCredentials: 'True' };
    const result = scanSecurityHeaders([
      page('https://a.test/api/data?x=1', cors),
      page('https://a.test/api/data?x=2', cors),
      page('https://a.test/ok', { accessControlAllowOrigin: '*' }),
      page('https://a.test/ok2', {
        accessControlAllowOrigin: 'https://c.test',
        accessControlAllowCredentials: 'true',
      }),
    ]);
    const hits = result.candidates.filter((c) => c.ruleId === 'cors.wildcard-with-credentials');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      target: 'https://a.test/api/data',
      severity: 'high',
      confidence: 1,
    });
  });
});
