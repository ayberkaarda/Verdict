import { TestSpecSchema } from '@verdict/shared';
import { describe, expect, it } from 'vitest';
import { buildSmokeSpecs, smokeSlug, type CrawledPage } from '../../src/browser/index.js';

function crawled(index: number, url: string, requestedUrl = url): CrawledPage {
  return {
    index,
    depth: index === 0 ? 0 : 1,
    url,
    requestedUrl,
    status: 200,
    navigationError: null,
    title: null,
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
    axe: {
      status: 'ok',
      scanSucceeded: true,
      violations: [],
      byImpact: { minor: 0, moderate: 0, serious: 0, critical: 0 },
    },
    vitals: { lcpMs: null, cls: null, ttfbMs: null },
    screenshotPath: null,
    blocked: [],
    durationMs: 1,
  };
}

const origin = 'http://127.0.0.1:4000';

describe('buildSmokeSpecs', () => {
  it('builds one smoke spec per page with the four smoke steps', () => {
    const specs = buildSmokeSpecs([crawled(0, `${origin}/`), crawled(1, `${origin}/about?x=1`)]);
    expect(specs).toHaveLength(2);
    for (const spec of specs) expect(TestSpecSchema.parse(spec)).toEqual(spec);
    expect(specs[1]?.steps).toEqual([
      { action: 'goto', path: '/about?x=1' },
      { action: 'expect_document_status', min: 200, max: 299 },
      { action: 'expect_no_page_errors', windowMs: 2000 },
      { action: 'expect_no_server_errors', windowMs: 2000 },
    ]);
    expect(specs.map((s) => [s.origin, s.category, s.priority])).toEqual([
      ['smoke', 'smoke', 'p0'],
      ['smoke', 'smoke', 'p1'],
    ]);
  });

  it('gives stable, unique slugs independent of the page set', () => {
    const a = buildSmokeSpecs([crawled(0, `${origin}/a-b`), crawled(1, `${origin}/a/b`)]);
    const b = buildSmokeSpecs([crawled(0, `${origin}/a/b`)]);
    expect(a[0]?.slug).not.toBe(a[1]?.slug);
    expect(b[0]?.slug).toBe(a[1]?.slug);
    expect(smokeSlug('/')).toMatch(/^smoke-home-[0-9a-f]{8}$/);
    expect(smokeSlug(`/${'x'.repeat(200)}`).length).toBeLessThanOrEqual(80);
  });

  it('skips duplicate paths and redacted URLs', () => {
    const specs = buildSmokeSpecs([
      crawled(0, `${origin}/`),
      crawled(1, `${origin}/`),
      crawled(2, `${origin}/x?token=[REDACTED:dynamic]`),
    ]);
    expect(specs).toHaveLength(1);
  });

  it('targets the requested same-origin URL and keeps the entry priority after a redirect', () => {
    const sibling = 'http://127.0.0.1:4001';
    const specs = buildSmokeSpecs([
      // The homepage redirects to /home: still the p0 entry page, tested from `/`.
      crawled(0, `${origin}/home`, `${origin}/`),
      // A link that redirects to a sibling service: the runner follows the chain from the link.
      crawled(1, `${sibling}/api-home`, `${origin}/sibling`),
    ]);
    expect(specs.map((s) => [s.steps[0], s.priority])).toEqual([
      [{ action: 'goto', path: '/' }, 'p0'],
      [{ action: 'goto', path: '/sibling' }, 'p1'],
    ]);
    expect(specs[0]?.slug).toBe(smokeSlug('/'));
  });
});
