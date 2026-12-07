// Builds the probe surface (SPEC §9.7) from what the run already found: crawled pages with the
// forms, query links and logout links the crawler captured, the discovered routes and the login
// spec. Everything is filtered to the probe scope's origins and deduplicated. No credential value
// enters the surface: forms carry input names and types only, and `hasCredentials` is a flag.

import type { LoginSpec } from '../auth/bootstrap.js';
import type { CrawledPage } from '../browser/crawler.js';
import type {
  CapturedForm,
  CapturedQueryLink,
  CapturedSessionLink,
  ProbeSurface,
  ProbeSurfacePage,
} from './types.js';

/** Upper bounds of one surface (the probes cap their own targets far lower). */
export const SURFACE_LIMITS = {
  pages: 200,
  forms: 64,
  queryLinks: 128,
  sessionLinks: 8,
  routes: 200,
} as const;

/** A crawled page, in the shape the surface reads (crawler `CrawledPage` fits). */
export type SurfaceCrawlPage = Pick<
  CrawledPage,
  'url' | 'status' | 'title' | 'forms' | 'queryLinks' | 'sessionLinks'
>;

export interface ProbeSurfaceInput {
  /** In-scope origins (`ProbeScope.origins`). */
  readonly origins: readonly string[];
  readonly pages: readonly SurfaceCrawlPage[];
  /** The crawl ran with the run's logged-in storage state. */
  readonly authenticated: boolean;
  /** Relative app paths of discovered routes. */
  readonly routes?: readonly string[];
  readonly loginSpec: LoginSpec | null;
  readonly hasCredentials: boolean;
}

function originOf(url: string): string | null {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return null;
  }
  return parsed.origin;
}

function pushUnique<T>(into: T[], seen: Set<string>, key: string, value: T, cap: number): void {
  if (into.length >= cap || seen.has(key)) return;
  seen.add(key);
  into.push(value);
}

/** A relative app path (`/orders/1`), or null. */
function appPath(route: string): string | null {
  if (!route.startsWith('/') || route.startsWith('//') || route.startsWith('/\\')) return null;
  const parsed = URL.parse(route, 'http://route.invalid');
  return parsed === null ? null : parsed.pathname;
}

/** The probe surface of the in-scope origins. */
export function buildProbeSurface(input: ProbeSurfaceInput): ProbeSurface {
  const origins = [...new Set(input.origins.map((origin) => originOf(origin)))].filter(
    (origin): origin is string => origin !== null,
  );
  const inScope = (url: string): boolean => {
    const origin = originOf(url);
    return origin !== null && origins.includes(origin);
  };

  const pages: ProbeSurfacePage[] = [];
  const forms: CapturedForm[] = [];
  const queryLinks: CapturedQueryLink[] = [];
  const sessionLinks: CapturedSessionLink[] = [];
  const seen = {
    pages: new Set<string>(),
    forms: new Set<string>(),
    queryLinks: new Set<string>(),
    sessionLinks: new Set<string>(),
  };

  for (const page of input.pages) {
    if (!inScope(page.url)) continue;
    pushUnique(
      pages,
      seen.pages,
      page.url,
      {
        url: page.url,
        status: page.status,
        title: page.title,
        authenticated: input.authenticated,
      },
      SURFACE_LIMITS.pages,
    );
    for (const form of page.forms ?? []) {
      // A form posting elsewhere is never a target; its page stays in the surface.
      if (!inScope(form.action)) continue;
      const key = `${form.method} ${form.action} ${form.inputs.map((field) => field.name).join(',')}`;
      pushUnique(
        forms,
        seen.forms,
        key,
        {
          pageUrl: form.pageUrl,
          action: form.action,
          method: form.method,
          inputs: form.inputs.map((field) => ({ name: field.name, type: field.type })),
          hasPassword: form.hasPassword,
        },
        SURFACE_LIMITS.forms,
      );
    }
    for (const link of page.queryLinks ?? []) {
      if (!inScope(link.url)) continue;
      pushUnique(
        queryLinks,
        seen.queryLinks,
        link.url,
        { url: link.url, pageUrl: link.pageUrl, params: [...link.params] },
        SURFACE_LIMITS.queryLinks,
      );
    }
    for (const link of page.sessionLinks ?? []) {
      if (!inScope(link.url)) continue;
      pushUnique(
        sessionLinks,
        seen.sessionLinks,
        `${link.via} ${link.method} ${link.url}`,
        { ...link },
        SURFACE_LIMITS.sessionLinks,
      );
    }
  }

  const routes: string[] = [];
  const seenRoutes = new Set<string>();
  for (const route of input.routes ?? []) {
    const path = appPath(route);
    if (path !== null) pushUnique(routes, seenRoutes, path, path, SURFACE_LIMITS.routes);
  }

  const loginSpec =
    input.loginSpec !== null && inScope(input.loginSpec.baseUrl) ? input.loginSpec : null;

  return {
    origins,
    pages,
    forms,
    queryLinks,
    sessionLinks,
    routes,
    loginSpec,
    hasCredentials: input.hasCredentials && loginSpec !== null,
  };
}
