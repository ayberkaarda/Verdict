import { createHash } from 'node:crypto';
import { TestSpecSchema, type TestSpec } from '@verdict/shared';
import type { CrawledPage } from './crawler.js';

// SmokeSpecFactory (SPEC §3.2): one smoke spec per discovered page. The slug is derived from the
// page path alone (readable part plus a short hash), so the same page gets the same slug in
// every run regardless of which other pages were found.
//
// The target is the URL the crawler requested, not the final URL after redirects: the crawler
// only requests links on the entry origin, so the path resolves against the right origin, and
// the runner re-walks (and re-checks) the same redirect chain. A final URL on a sibling origin
// would otherwise be resolved against the entry origin and test a different endpoint, and a
// homepage that redirects to `/home` would lose its p0 priority.

/** SPEC §3.2: the observation window of the smoke assertions. */
export const SMOKE_OBSERVATION_WINDOW_MS = 2000;

const SLUG_MAX = 80;
const HASH_LENGTH = 8;
const TITLE_MAX = 120;
/** A redacted URL no longer points at the real page; no spec is built from it. */
const REDACTED_MARKER = '[REDACTED:';

/** `pathname + search` of a crawled page URL, or `null` if it is not usable as a goto path. */
function appPath(url: string): string | null {
  if (url.includes(REDACTED_MARKER) || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

export function smokeSlug(path: string): string {
  const hash = createHash('sha256').update(path).digest('hex').slice(0, HASH_LENGTH);
  const readable =
    path
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'home';
  const room = SLUG_MAX - 'smoke-'.length - HASH_LENGTH - 1;
  return `smoke-${readable.slice(0, room).replace(/-+$/, '')}-${hash}`;
}

export function buildSmokeSpecs(pages: readonly CrawledPage[]): TestSpec[] {
  const specs: TestSpec[] = [];
  const paths = new Set<string>();
  for (const page of [...pages].sort((a, b) => a.index - b.index)) {
    const path = appPath(page.requestedUrl);
    if (path === null || paths.has(path)) continue;
    const parsed = TestSpecSchema.safeParse({
      slug: smokeSlug(path),
      title: `Smoke: ${path}`.slice(0, TITLE_MAX),
      category: 'smoke',
      priority: path === '/' ? 'p0' : 'p1',
      requiresAuth: false,
      origin: 'smoke',
      steps: [
        { action: 'goto', path },
        { action: 'expect_document_status', min: 200, max: 299 },
        { action: 'expect_no_page_errors', windowMs: SMOKE_OBSERVATION_WINDOW_MS },
        { action: 'expect_no_server_errors', windowMs: SMOKE_OBSERVATION_WINDOW_MS },
      ],
    });
    // A path the DSL refuses (too long, odd characters) gets no smoke spec.
    if (!parsed.success) continue;
    paths.add(path);
    specs.push(parsed.data);
  }
  return specs;
}
