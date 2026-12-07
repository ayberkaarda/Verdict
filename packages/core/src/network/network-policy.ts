import { isIP } from 'node:net';
import {
  request as playwrightRequest,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Frame,
  type Page,
  type Request,
  type Response,
  type Route,
  type WebSocketRoute,
} from 'playwright';
import {
  blockedSeverity,
  urlForLog,
  withoutCredentials,
  type BlockedReason,
  type BlockedRequest,
} from './blocked-request.js';
import { destinationOrigin, type OriginSet } from './origin-set.js';
import { cookieHeader, parseSetCookie } from './set-cookie.js';

// NetworkPolicy (SPEC §4.4), browser side. Every request of a test context goes through one
// route handler:
// - origins outside the OriginSet and the user's allowlist are aborted and logged;
// - allowed requests are forwarded hop by hop with `maxRedirects: 0` and every `Location` is
//   checked before the next hop is fetched. Playwright (Chromium) does not call the route
//   handler again for the browser's own request to a redirect target: a 3xx fulfilled to the
//   browser is followed natively and unchecked. The handler therefore walks the redirect chain
//   itself and never hands the browser a 3xx:
//   - a redirected navigation (page, popup or frame) is aborted at its first redirect, after
//     the `Location` is checked: the browser's own request for the target would not be routed,
//     and fulfilling the target's response under the original URL would commit a document under
//     an origin it did not come from. The checked target is logged as `redirectTo`;
//     {@link gotoFollowingRedirects} navigates to it afresh, through this handler again;
//   - other redirected requests are answered with the final response under the original URL,
//     unless they are CORS-mode requests that left their origin (those are aborted);
// - allowlisted origins outside the OriginSet only serve assets: bodyless GET/HEAD with a fixed
//   list of safe headers, fetched through a fresh credential-free request context, so cookies
//   (which are not port-scoped), credentials, API keys and form bodies never leave the
//   OriginSet, and their `Set-Cookie` headers never enter the browser's jar;
// - `route.fulfill()` would add permissive credentialed CORS headers to a cross-origin response
//   that has none. A cross-origin request to the OriginSet from a document outside it is
//   refused; for every other cross-origin request a response without
//   `Access-Control-Allow-Origin` gets one that never matches, so the browser's own CORS check
//   fails as it would without interception.
// - a pinned host (a loopback attach name, SPEC §4.6) is fetched from its verified address with
//   the name in `Host`: Playwright's request contexts resolve names in Node, so a DNS change
//   after the check would otherwise move every routed request. Such a hop runs in a fresh request
//   context; the browser context's cookies for the name are sent explicitly and the cookies it
//   sets are stored under the name, so the jar behaves as if the name had been fetched;
// - the `blocked_requests` log holds URLs without credentials, redacted as a whole and then
//   capped; the full targets of checked redirects stay in memory for `gotoFollowingRedirects`.
// Probe contexts (SPEC §9.7) add two checks on every hop, redirect hops included: with
// `loopbackOnly` a host that is not a loopback literal, `localhost` or a name pinned to a loopback
// address is aborted (`origin_not_allowed`), and a `requestGuard` that answers `false` aborts the
// request (`external_method_not_allowed`).
// WebSockets are routed too: OriginSet origins pass through, all others are closed. Playwright
// only routes WebSockets of documents, so workers are disabled: every fulfilled document carries
// `Content-Security-Policy: worker-src 'none'`, which local-scheme children (about:blank,
// srcdoc, blob:, data: frames and popups) inherit. Service workers are also blocked when the
// context is created, because `context.route()` cannot see them; service-worker script fetches
// are refused here as well.

export interface NetworkPolicyOptions {
  /** The run's verified origins; the only origins that see credentials. */
  readonly originSet: OriginSet;
  /** The user's network allowlist (CDNs, fonts, ...); fetched without credentials. */
  readonly allowlist?: OriginSet;
  /** Called for every blocked request, after it is added to {@link NetworkPolicy.blocked}. */
  readonly onBlocked?: (entry: BlockedRequest) => void;
  /** Timeout for each forwarded hop, in milliseconds (default 30 000). */
  readonly fetchTimeoutMs?: number;
  /** Redacts each logged URL as a whole, before it is capped (SPEC §11.1). Default: none. */
  readonly redact?: (text: string) => string;
  /**
   * Host name -> verified address (SPEC §4.6): hops to a pinned name connect to its address.
   * The browser pool pins its own resolver to the same addresses.
   */
  readonly hostPins?: Readonly<Record<string, string>>;
  /**
   * Abort every request whose host is not a loopback literal (127.0.0.0/8, [::1]), `localhost`
   * or a name pinned to a loopback address in `hostPins` (probe contexts, SPEC §9.7).
   */
  readonly loopbackOnly?: boolean;
  /**
   * Called for every request before it is forwarded (after the origin checks): `false` aborts
   * it and logs it as blocked. Probe contexts refuse every method but GET and HEAD, except a POST
   * to a registered login or logout form action.
   */
  readonly requestGuard?: NetworkRequestGuard;
}

/** The parts of a browser request a {@link NetworkRequestGuard} decides on. */
export interface GuardedRequest {
  /** Upper-case HTTP method. */
  readonly method: string;
  /** The full request URL (not redacted; never logged by the guard). */
  readonly url: string;
  /** Playwright's resource type (`document`, `fetch`, `xhr`, `image`, ...). */
  readonly resourceType: string;
  /** A main-frame or sub-frame navigation request. */
  readonly isNavigation: boolean;
}

/** Decides whether a browser request may be forwarded; `false` aborts it. */
export type NetworkRequestGuard = (request: GuardedRequest) => boolean;

export interface NetworkPolicy {
  /** The `blocked_requests` log, in order. */
  readonly blocked: readonly BlockedRequest[];
  /**
   * The full URL and redirect target of an entry of {@link blocked}: without credentials, but
   * neither redacted nor capped. In memory only, to follow a checked redirect.
   */
  fullUrls(
    entry: BlockedRequest,
  ): { readonly url: string; readonly redirectTo?: string } | undefined;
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
/** Longest wait for Chromium's error page after a blocked navigation. */
const ERROR_PAGE_TIMEOUT_MS = 5_000;

/**
 * The only request headers forwarded to an allowlisted origin outside the OriginSet. Anything
 * else (`Authorization`, API keys, custom tokens, cookies) stays inside the OriginSet.
 */
const EXTERNAL_SAFE_HEADERS = new Set([
  'accept',
  'accept-language',
  'cache-control',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-range',
  'if-unmodified-since',
  'origin',
  'pragma',
  'range',
  'referer',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user',
  'upgrade-insecure-requests',
  'user-agent',
]);

/** Resource types that are fetched in CORS mode (or are documents) even without an `Origin`. */
const CORS_RESOURCE_TYPES = new Set([
  'fetch',
  'xhr',
  'eventsource',
  'font',
  'manifest',
  'document',
]);

/** Added to every fulfilled document: no dedicated, shared or service worker can start. */
const WORKER_CSP = "worker-src 'none'";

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

/**
 * Response headers dropped from a buffered OriginSet response: framing headers that no longer
 * apply to the already-decoded body. Its cookies go to the browser with it.
 */
const DECODED_DROPPED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);

function hostnameOf(url: string): string {
  if (!URL.canParse(url)) return '';
  const { hostname } = new URL(url);
  return (hostname.startsWith('[') ? hostname.slice(1, -1) : hostname).toLowerCase();
}

function isLoopbackLiteral(host: string): boolean {
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const v4 = host.startsWith('::ffff:') ? host.slice('::ffff:'.length) : host;
  return isIP(v4) === 4 && v4.startsWith('127.');
}

/** `true` for a loopback literal, `localhost`, or a name pinned to a loopback address. */
function isLoopbackHost(url: string, pins: ReadonlyMap<string, string>): boolean {
  const host = hostnameOf(url).replace(/\.$/, '');
  if (host === '') return false;
  if (isLoopbackLiteral(host) || host === 'localhost') return true;
  const pinned = pins.get(host);
  return pinned !== undefined && isLoopbackLiteral(pinned.toLowerCase());
}

function hostPinMap(pins: Readonly<Record<string, string>> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const [host, address] of Object.entries(pins ?? {})) {
    if (isIP(address) === 0) throw new Error(`not a host pin: ${host} -> ${address}`);
    map.set(host.toLowerCase(), address);
  }
  return map;
}

/** One hop of a redirect chain as the handler fetches it. */
interface Hop {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer | null;
}

/**
 * A fetched hop: the live response of the browser context's request context (OriginSet), or a
 * buffered one (credential-free, or fetched from a pinned address).
 */
type HopResult =
  | { readonly kind: 'origin'; readonly response: APIResponse }
  | {
      readonly kind: 'buffered';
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

/** Headers for a hop to an allowlisted origin outside the OriginSet. */
function externalHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!EXTERNAL_SAFE_HEADERS.has(lower)) continue;
    // A forwarded hop keeps the referrer of the original request; reduce it to its origin.
    if (lower === 'referer') {
      if (URL.canParse(value)) result[name] = `${new URL(value).origin}/`;
      continue;
    }
    result[name] = value;
  }
  return result;
}

/** A hop that may go to an allowlisted origin outside the OriginSet. */
function isBodylessRead(hop: Hop): boolean {
  return (hop.method === 'GET' || hop.method === 'HEAD') && (hop.body?.length ?? 0) === 0;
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
  const { originSet, allowlist, onBlocked, redact } = options;
  const timeout = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const pins = hostPinMap(options.hostPins);
  const loopbackOnly = options.loopbackOnly === true;
  const guard = options.requestGuard;
  const blocked: BlockedRequest[] = [];
  const full = new WeakMap<BlockedRequest, { url: string; redirectTo?: string }>();
  let disposed = false;

  /** Logs `entry`; `url` and `redirectTo` are the raw URLs, prepared for the log here. */
  const record = (entry: Omit<BlockedRequest, 't' | 'severity'>): void => {
    if (disposed) return;
    const { url, redirectTo, ...rest } = entry;
    const logged: BlockedRequest = {
      t: Date.now(),
      severity: blockedSeverity(entry.resourceType),
      ...rest,
      url: urlForLog(url, redact),
      ...(redirectTo === undefined ? {} : { redirectTo: urlForLog(redirectTo, redact) }),
    };
    full.set(logged, {
      url: withoutCredentials(url),
      ...(redirectTo === undefined ? {} : { redirectTo: withoutCredentials(redirectTo) }),
    });
    blocked.push(logged);
    onBlocked?.(logged);
  };

  const block = async (
    route: Route,
    req: Request,
    reason: BlockedReason,
    redirectTo?: string,
  ): Promise<void> => {
    record({
      url: req.url(),
      origin: destinationOrigin(req.url()),
      method: req.method(),
      resourceType: req.resourceType(),
      reason,
      ...(redirectTo === undefined ? {} : { redirectTo }),
    });
    await route.abort('blockedbyclient');
  };

  const isAllowed = (url: string): boolean =>
    (originSet.has(url) || (allowlist?.has(url) ?? false)) &&
    (!loopbackOnly || isLoopbackHost(url, pins));

  /** A hop to a pinned host: fetched from the pinned address in a fresh request context. */
  const fetchPinned = async (hop: Hop, address: string, origin: boolean): Promise<HopResult> => {
    const target = new URL(hop.url);
    const host = target.host;
    target.hostname = isIP(address) === 6 ? `[${address}]` : address;
    const headers = origin
      ? withoutHeaders(hop.headers, new Set([...HOP_HEADERS, 'cookie', 'cookie2']))
      : externalHeaders(hop.headers);
    headers['host'] = host;
    if (origin) {
      const cookie = cookieHeader(await context.cookies(hop.url));
      if (cookie !== undefined) headers['cookie'] = cookie;
    }
    const api = await playwrightRequest.newContext();
    try {
      const response = await api.fetch(target.href, {
        method: hop.method,
        headers,
        ...(origin && hop.body !== null ? { data: hop.body } : {}),
        maxRedirects: 0,
        failOnStatusCode: false,
        timeout,
      });
      const body = await response.body();
      const setCookies = response
        .headersArray()
        .filter((header) => header.name.toLowerCase() === 'set-cookie')
        .map((header) => header.value);
      if (origin) await storeCookies(hop.url, setCookies);
      return {
        kind: 'buffered',
        status: response.status(),
        headers: withoutHeaders(
          response.headers(),
          origin ? DECODED_DROPPED_RESPONSE_HEADERS : CREDENTIAL_FREE_DROPPED_RESPONSE_HEADERS,
        ),
        body,
      };
    } finally {
      await api.dispose();
    }
  };

  /** Stores the cookies a pinned OriginSet response set, under the pinned name. */
  const storeCookies = async (url: string, headers: readonly string[]): Promise<void> => {
    for (const header of headers) {
      const cookie = parseSetCookie(header, url, Date.now());
      if (cookie === undefined) continue;
      try {
        if (cookie.expired) {
          await context.clearCookies({
            name: cookie.name,
            domain: cookie.domain,
            path: cookie.path,
          });
        } else {
          await context.addCookies([
            {
              name: cookie.name,
              value: cookie.value,
              domain: cookie.domain,
              path: cookie.path,
              expires: cookie.expires,
              httpOnly: cookie.httpOnly,
              secure: cookie.secure,
              sameSite: cookie.sameSite,
            },
          ]);
        }
      } catch {
        // A cookie the browser refuses is dropped, as the browser itself would drop it.
      }
    }
  };

  const fetchHop = async (route: Route, hop: Hop, first: boolean): Promise<HopResult> => {
    const address = pins.get(hostnameOf(hop.url));
    if (address !== undefined) return fetchPinned(hop, address, originSet.has(hop.url));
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
        headers: externalHeaders(hop.headers),
        maxRedirects: 0,
        failOnStatusCode: false,
        timeout,
      });
      return {
        kind: 'buffered',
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
    originHeader: string | undefined,
  ): Promise<void> => {
    const navigation = req.isNavigationRequest();
    try {
      if (
        redirected &&
        destinationOrigin(hop.url) !== destinationOrigin(req.url()) &&
        (originHeader !== undefined || CORS_RESOURCE_TYPES.has(req.resourceType()))
      ) {
        // Served under the original URL, the response would pass as same-origin (or get
        // Playwright's synthetic CORS headers) although it came from another origin.
        await block(route, req, 'redirect_not_replayable', hop.url);
        return;
      }
      const headers: Record<string, string> = {
        ...(result.kind === 'origin' ? result.response.headers() : result.headers),
      };
      if (navigation || req.resourceType() === 'document') {
        const csp = headers['content-security-policy'];
        headers['content-security-policy'] =
          csp === undefined ? WORKER_CSP : `${csp}, ${WORKER_CSP}`;
      }
      if (
        originHeader !== undefined &&
        destinationOrigin(originHeader) !== destinationOrigin(req.url()) &&
        headers['access-control-allow-origin'] === undefined
      ) {
        // Without this, Playwright allows the requesting origin with credentials. The value never
        // equals the requesting origin, so the browser refuses the read as it natively would.
        headers['access-control-allow-origin'] =
          originHeader === 'null' ? 'https://cors-denied.invalid' : 'null';
      }
      if (result.kind === 'origin') {
        await route.fulfill({ response: result.response, headers });
      } else {
        await route.fulfill({ status: result.status, headers, body: result.body });
      }
    } finally {
      // Playwright keeps every fetched body until the context closes otherwise.
      await release(result);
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

    // Cross-origin fetches and XHRs carry an `Origin`; navigations are not subject to CORS.
    const originHeader = req.isNavigationRequest() ? undefined : req.headers()['origin'];
    if (
      originHeader !== undefined &&
      destinationOrigin(originHeader) !== destinationOrigin(url) &&
      originSet.has(url) &&
      !originSet.has(originHeader)
    ) {
      await block(route, req, 'cross_origin_not_allowed');
      return;
    }

    let hop: Hop = {
      url,
      method: req.method(),
      headers: req.headers(),
      body: req.postDataBuffer(),
    };
    for (let redirects = 0; ; redirects += 1) {
      if (
        guard !== undefined &&
        !guard({
          method: hop.method.toUpperCase(),
          url: hop.url,
          resourceType: req.resourceType(),
          isNavigation: req.isNavigationRequest(),
        })
      ) {
        await block(
          route,
          req,
          'external_method_not_allowed',
          redirects === 0 ? undefined : hop.url,
        );
        return;
      }
      if (!originSet.has(hop.url) && !isBodylessRead(hop)) {
        await block(
          route,
          req,
          'external_method_not_allowed',
          redirects === 0 ? undefined : hop.url,
        );
        return;
      }
      let result: HopResult;
      try {
        result = await fetchHop(route, hop, redirects === 0);
      } catch {
        await route.abort('failed');
        return;
      }
      const location = locationOf(result);
      if (!isRedirect(statusOf(result)) || location === undefined) {
        await finish(route, req, result, hop, redirects > 0, originHeader);
        return;
      }
      await release(result);
      const target = URL.canParse(location, hop.url) ? new URL(location, hop.url).href : null;
      if (target === null || !isAllowed(target)) {
        await block(route, req, 'redirect_not_allowed', target ?? location);
        return;
      }
      if (req.isNavigationRequest()) {
        // Never handed to the browser (its next request would not be routed) and never replaced
        // by the target's response (that would commit it under this URL's origin).
        await block(route, req, 'redirect_not_replayable', target);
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
      if (originSet.has(url) && (!loopbackOnly || isLoopbackHost(url, pins))) {
        ws.connectToServer();
        return;
      }
      record({
        url,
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
    fullUrls: (entry) => full.get(entry),
    dispose(): Promise<void> {
      disposed = true;
      return Promise.resolve();
    },
  };
}

/**
 * `page.goto(url)` that follows redirects safely. The policy aborts a redirected navigation at
 * its first redirect and logs the checked target; this navigates to that target afresh, so every
 * hop is a navigation of its own and goes through the route handler (at most
 * {@link NETWORK_POLICY_MAX_REDIRECTS} hops). Navigations a page starts itself (links, forms,
 * popups, frames) are not followed: their blocked entries carry the target in `redirectTo`.
 */
export async function gotoFollowingRedirects(
  page: Page,
  policy: NetworkPolicy,
  url: string,
  options?: Parameters<Page['goto']>[1],
): Promise<Response | null> {
  let target = url;
  for (let hops = 0; ; hops += 1) {
    const mark = policy.blocked.length;
    // Chromium commits an error page for a blocked navigation shortly after `goto` rejects; a
    // navigation started before that is interrupted by it. Watch for it from the start.
    let errorPageCommitted = (): void => undefined;
    const errorPage = new Promise<void>((resolve) => {
      errorPageCommitted = resolve;
    });
    const onNavigated = (frame: Frame): void => {
      if (frame === page.mainFrame() && frame.url().startsWith('chrome-error:')) {
        errorPageCommitted();
      }
    };
    page.on('framenavigated', onNavigated);
    try {
      return await page.goto(target, options);
    } catch (error) {
      const requested = withoutCredentials(URL.canParse(target) ? new URL(target).href : target);
      const entry = policy.blocked
        .slice(mark)
        .find(
          (blocked) =>
            blocked.reason === 'redirect_not_replayable' &&
            blocked.resourceType === 'document' &&
            blocked.method === 'GET' &&
            policy.fullUrls(blocked)?.url === requested,
        );
      // The full target, never the logged one (redacted and capped).
      const next = entry === undefined ? undefined : policy.fullUrls(entry)?.redirectTo;
      if (next === undefined || hops >= NETWORK_POLICY_MAX_REDIRECTS) {
        throw error;
      }
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        errorPage,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ERROR_PAGE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      target = next;
    } finally {
      page.off('framenavigated', onNavigated);
    }
  }
}
