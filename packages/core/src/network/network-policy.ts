import {
  request as playwrightRequest,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Request,
  type Route,
  type WebSocketRoute,
} from 'playwright';
import {
  blockedSeverity,
  urlForLog,
  type BlockedReason,
  type BlockedRequest,
} from './blocked-request.js';
import { destinationOrigin, type OriginSet } from './origin-set.js';

// NetworkPolicy (SPEC §4.4), browser side. Every request of a test context goes through one
// route handler:
// - origins outside the OriginSet and the user's allowlist are aborted and logged;
// - allowed requests are forwarded hop by hop with `maxRedirects: 0` and every `Location` is
//   checked before the next hop is fetched. Playwright (Chromium) does not call the route
//   handler again for the browser's own request to a redirect target: a 3xx fulfilled to the
//   browser is followed natively and unchecked. The handler therefore walks the redirect chain
//   itself and never hands the browser a 3xx it has not resolved (see `finish`);
// - allowlisted origins outside the OriginSet are fetched through a fresh credential-free
//   request context, so cookies (which are not port-scoped) and credentials never leave the
//   OriginSet, and their `Set-Cookie` headers never enter the browser's jar.
// WebSockets are routed too: OriginSet origins pass through, all others are closed. Service
// workers are blocked when the context is created, because `context.route()` cannot see them;
// service-worker script fetches are also refused here.

export interface NetworkPolicyOptions {
  /** The run's verified origins; the only origins that see credentials. */
  readonly originSet: OriginSet;
  /** The user's network allowlist (CDNs, fonts, ...); fetched without credentials. */
  readonly allowlist?: OriginSet;
  /** Called for every blocked request, after it is added to {@link NetworkPolicy.blocked}. */
  readonly onBlocked?: (entry: BlockedRequest) => void;
  /** Timeout for each forwarded hop, in milliseconds (default 30 000). */
  readonly fetchTimeoutMs?: number;
}

export interface NetworkPolicy {
  /** The `blocked_requests` log, in order. */
  readonly blocked: readonly BlockedRequest[];
  /** Stops recording; pending handlers abort. Call after the browser context is closed. */
  dispose(): Promise<void>;
}

export interface PolicedContext {
  readonly context: BrowserContext;
  readonly policy: NetworkPolicy;
}

/** Most redirects followed for one browser request (Chromium allows 20). */
export const NETWORK_POLICY_MAX_REDIRECTS = 10;

/** Headers that carry credentials; never forwarded outside the OriginSet. */
const CREDENTIAL_HEADERS = new Set(['cookie', 'cookie2', 'authorization', 'proxy-authorization']);
/** Headers recomputed for every hop. */
const HOP_HEADERS = new Set(['host', 'content-length']);
/**
 * Response headers dropped from a credential-free response before it reaches the browser: its
 * cookies, and framing headers that no longer apply to the already-decoded body.
 */
const CREDENTIAL_FREE_DROPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400 && status !== 304;
}

function withoutHeaders(
  headers: Readonly<Record<string, string>>,
  drop: ReadonlySet<string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!drop.has(name.toLowerCase())) result[name] = value;
  }
  return result;
}

/** One hop of a redirect chain as the handler fetches it. */
interface Hop {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer | null;
}

/** A fetched hop: the live response (OriginSet) or a buffered credential-free one. */
type HopResult =
  | { readonly kind: 'origin'; readonly response: APIResponse }
  | {
      readonly kind: 'credential_free';
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Buffer;
    };

const statusOf = (result: HopResult): number =>
  result.kind === 'origin' ? result.response.status() : result.status;

const locationOf = (result: HopResult): string | undefined =>
  (result.kind === 'origin' ? result.response.headers() : result.headers)['location'];

async function release(result: HopResult): Promise<void> {
  if (result.kind === 'origin') await result.response.dispose().catch(() => undefined);
}

/** The request for the next hop, following fetch's method rules for redirects. */
function nextHop(previous: Hop, status: number, target: string): Hop {
  const toGet =
    status === 303 || ((status === 301 || status === 302) && previous.method === 'POST');
  const method = toGet && previous.method !== 'HEAD' ? 'GET' : previous.method;
  let headers = withoutHeaders(
    previous.headers,
    toGet ? new Set(['content-type']) : new Set<string>(),
  );
  if (destinationOrigin(target) !== destinationOrigin(previous.url)) {
    headers = withoutHeaders(headers, CREDENTIAL_HEADERS);
  }
  return { url: target, method, headers, body: toGet ? null : previous.body };
}

/**
 * Creates a browser context with service workers blocked and the network policy installed
 * before any page exists. This is the only supported way to create a test context.
 *
 * `local-network-access` is granted because documents fulfilled by the route handler have no
 * address space of their own, and Chromium would otherwise refuse their WebSockets to the
 * (loopback) OriginSet. The policy itself decides which origins are reachable.
 */
export async function createPolicedContext(
  browser: Browser,
  policyOptions: NetworkPolicyOptions,
  contextOptions: BrowserContextOptions = {},
): Promise<PolicedContext> {
  const permissions = [...new Set([...(contextOptions.permissions ?? []), 'local-network-access'])];
  const context = await browser.newContext({
    ...contextOptions,
    permissions,
    serviceWorkers: 'block',
  });
  try {
    const policy = await installNetworkPolicy(context, policyOptions);
    return { context, policy };
  } catch (error) {
    await context.close();
    throw error;
  }
}

/**
 * Installs the route handlers on `context`. The context must have been created with
 * `serviceWorkers: 'block'` (use {@link createPolicedContext}).
 */
export async function installNetworkPolicy(
  context: BrowserContext,
  options: NetworkPolicyOptions,
): Promise<NetworkPolicy> {
  const { originSet, allowlist, onBlocked } = options;
  const timeout = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const blocked: BlockedRequest[] = [];
  let disposed = false;

  const record = (entry: Omit<BlockedRequest, 't' | 'severity'>): void => {
    if (disposed) return;
    const full: BlockedRequest = {
      t: Date.now(),
      severity: blockedSeverity(entry.resourceType),
      ...entry,
    };
    blocked.push(full);
    onBlocked?.(full);
  };

  const block = async (
    route: Route,
    req: Request,
    reason: BlockedReason,
    redirectTo?: string,
  ): Promise<void> => {
    record({
      url: urlForLog(req.url()),
      origin: destinationOrigin(req.url()),
      method: req.method(),
      resourceType: req.resourceType(),
      reason,
      ...(redirectTo === undefined ? {} : { redirectTo: urlForLog(redirectTo) }),
    });
    await route.abort('blockedbyclient');
  };

  const isAllowed = (url: string): boolean => originSet.has(url) || (allowlist?.has(url) ?? false);

  const fetchHop = async (route: Route, hop: Hop, first: boolean): Promise<HopResult> => {
    if (originSet.has(hop.url)) {
      // The browser context's own request context: it shares the cookie jar.
      const response = first
        ? await route.fetch({ maxRedirects: 0, timeout })
        : await context.request.fetch(hop.url, {
            method: hop.method,
            headers: withoutHeaders(hop.headers, HOP_HEADERS),
            ...(hop.body === null ? {} : { data: hop.body }),
            maxRedirects: 0,
            failOnStatusCode: false,
            timeout,
          });
      return { kind: 'origin', response };
    }
    // Allowlisted but outside the OriginSet: a fresh context with no cookies and no credentials.
    const api = await playwrightRequest.newContext();
    try {
      const response = await api.fetch(hop.url, {
        method: hop.method,
        headers: withoutHeaders(withoutHeaders(hop.headers, HOP_HEADERS), CREDENTIAL_HEADERS),
        ...(hop.body === null ? {} : { data: hop.body }),
        maxRedirects: 0,
        failOnStatusCode: false,
        timeout,
      });
      return {
        kind: 'credential_free',
        status: response.status(),
        headers: withoutHeaders(response.headers(), CREDENTIAL_FREE_DROPPED_RESPONSE_HEADERS),
        body: await response.body(),
      };
    } finally {
      await api.dispose();
    }
  };

  /** Hands the final response of a (possibly redirected) chain to the browser. */
  const finish = async (
    route: Route,
    req: Request,
    result: HopResult,
    hop: Hop,
    redirected: boolean,
  ): Promise<void> => {
    if (
      redirected &&
      req.isNavigationRequest() &&
      originSet.has(hop.url) &&
      (hop.method === 'GET' || hop.method === 'HEAD')
    ) {
      // A navigation must end on the final URL, so the browser gets one redirect straight to the
      // resolved, already-checked target and loads it itself (an OriginSet GET, fetched twice).
      await release(result);
      await route.fulfill({ status: 302, headers: { location: hop.url } });
      return;
    }
    // Other redirected requests are answered with the final response under the original URL.
    if (result.kind === 'origin') {
      await route.fulfill({ response: result.response });
    } else {
      await route.fulfill({
        status: result.status,
        headers: { ...result.headers },
        body: result.body,
      });
    }
  };

  const handle = async (route: Route, req: Request): Promise<void> => {
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) {
      await route.continue();
      return;
    }
    if (!/^(?:https?|wss?):/i.test(url)) {
      await block(route, req, 'scheme_not_allowed');
      return;
    }
    // Also refuses bind-all hosts (0.0.0.0, ::), which are never destinations.
    if (!isAllowed(url)) {
      await block(route, req, 'origin_not_allowed');
      return;
    }
    // Belt and braces next to `serviceWorkers: 'block'`: refuse service-worker script fetches.
    if ((await req.headerValue('service-worker')) === 'script') {
      await block(route, req, 'service_worker_not_allowed');
      return;
    }

    let hop: Hop = {
      url,
      method: req.method(),
      headers: req.headers(),
      body: req.postDataBuffer(),
    };
    for (let redirects = 0; ; redirects += 1) {
      let result: HopResult;
      try {
        result = await fetchHop(route, hop, redirects === 0);
      } catch {
        await route.abort('failed');
        return;
      }
      const location = locationOf(result);
      if (!isRedirect(statusOf(result)) || location === undefined) {
        await finish(route, req, result, hop, redirects > 0);
        return;
      }
      await release(result);
      const target = URL.canParse(location, hop.url) ? new URL(location, hop.url).href : null;
      if (target === null || !isAllowed(target)) {
        await block(route, req, 'redirect_not_allowed', target ?? location);
        return;
      }
      if (redirects + 1 > NETWORK_POLICY_MAX_REDIRECTS) {
        await route.abort('failed');
        return;
      }
      hop = nextHop(hop, statusOf(result), target);
    }
  };

  await context.route(
    () => true,
    (route, req) =>
      handle(route, req).catch(async () => {
        // The context may be closing; make sure the request never proceeds unchecked.
        await route.abort('failed').catch(() => undefined);
      }),
  );

  await context.routeWebSocket(
    () => true,
    (ws: WebSocketRoute) => {
      const url = ws.url();
      if (originSet.has(url)) {
        ws.connectToServer();
        return;
      }
      record({
        url: urlForLog(url),
        origin: destinationOrigin(url),
        method: 'GET',
        resourceType: 'websocket',
        reason: 'websocket_not_allowed',
      });
      return ws.close({ code: 1008, reason: 'Blocked by network policy' });
    },
  );

  return {
    blocked,
    dispose(): Promise<void> {
      disposed = true;
      return Promise.resolve();
    },
  };
}
