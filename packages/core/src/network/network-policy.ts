import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';
import { Agent, request as undiciRequest } from 'undici';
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
import { documentHardeningScript, hardenDocumentBody } from './document-hardening.js';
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
// Probe contexts (SPEC §9.7) tighten this on every hop: with `loopbackOnly` a host that is not a
// loopback literal, `localhost` or a name pinned to a loopback address is aborted
// (`origin_not_allowed`), and every hop is fetched from a verified loopback address (a literal, the
// pin, or every resolved address of `localhost` checked) in a request bound to the policy's
// lifetime with the body capped while it is read; a `requestGuard` that answers `false` and a
// `dispatchGate` that refuses abort the request (`external_method_not_allowed`), and the gate
// serialises and charges every hop; `followRedirects: false` stops every redirect at its first
// hop; `allowWebSockets: false` closes every WebSocket; `disablePeerNetworking` removes WebRTC
// and WebTransport, which no route handler can see.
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
  /**
   * Called for every hop after the guard; resolves to a release function called once the hop's
   * response is in, or `null` to abort the request. Probe contexts charge the request budget and
   * keep one request in flight here.
   */
  readonly dispatchGate?: NetworkDispatchGate;
  /** Follow subresource redirects inside the allowed origins (default true). */
  readonly followRedirects?: boolean;
  /** Pass WebSockets to OriginSet origins through (default true). */
  readonly allowWebSockets?: boolean;
  /** Remove WebRTC and WebTransport from every document of the context (probe contexts). */
  readonly disablePeerNetworking?: boolean;
  /** Aborts every request the policy fetches itself (in addition to `dispose`). */
  readonly signal?: AbortSignal;
  /** Bodies of hops fetched by the policy itself are refused beyond this size (default 64 MiB). */
  readonly maxResponseBytes?: number;
  /** Resolves `localhost` for `loopbackOnly` contexts; injectable for tests. */
  readonly resolveHost?: (hostname: string) => Promise<readonly LookupAddress[]>;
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
  /** The page that issued the request; null when it has none (a worker). */
  readonly page: Page | null;
}

/** Decides whether a browser request may be forwarded; `false` aborts it. */
export type NetworkRequestGuard = (request: GuardedRequest) => boolean;

/** Admits one hop: a release function to call once its response is in, or `null` to refuse. */
export type NetworkDispatchGate = (request: GuardedRequest) => Promise<(() => void) | null>;

export interface NetworkPolicy {
  /** The `blocked_requests` log, in order. */
  readonly blocked: readonly BlockedRequest[];
  /**
   * The full URL and redirect target of an entry of {@link blocked}: without credentials, but
   * neither redacted nor capped. In memory only, to follow a checked redirect.
   */
  fullUrls(
    entry: BlockedRequest,
  ): { readonly url: string; readonly redirectTo?: string; readonly status?: number } | undefined;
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
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
/** Framing headers of a raw (not decoded) response the policy re-frames itself. */
const RAW_DROPPED_RESPONSE_HEADERS = new Set(['content-length', 'transfer-encoding']);
const RAW_CREDENTIAL_FREE_DROPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'content-length',
  'transfer-encoding',
]);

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

/** Framing headers that no longer apply to a body the policy decoded and rewrote. */
const DECODED_FRAMING_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);

/**
 * A buffered body without its `Content-Encoding` (decompressed up to `maxBytes`); null when it
 * cannot be decoded, so the document is not served unread.
 */
function decodeContent(
  body: Buffer,
  encoding: string | undefined,
  maxBytes: number,
): Buffer | null {
  const name = (encoding ?? '').trim().toLowerCase();
  const options = { maxOutputLength: Math.max(maxBytes, 1) };
  try {
    switch (name) {
      case '':
      case 'identity':
        return body;
      case 'gzip':
      case 'x-gzip':
        return gunzipSync(body, options);
      case 'deflate':
        try {
          return inflateSync(body, options);
        } catch {
          // Some servers send raw deflate without the zlib wrapper, as browsers accept.
          return inflateRawSync(body, options);
        }
      case 'br':
        return brotliDecompressSync(body, options);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** HTML or XHTML, or no declared type (the browser may sniff it as HTML). */
function isMarkup(contentType: string | undefined): boolean {
  if (contentType === undefined) return true;
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return type === '' || type === 'text/html' || type === 'application/xhtml+xml';
}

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

/** The canonical host of a URL for pin lookups: lower case, no brackets, no trailing dot. */
function pinKey(hostname: string): string {
  const bare = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  return bare.toLowerCase().replace(/\.$/, '');
}

function hostnameOf(url: string): string {
  if (!URL.canParse(url)) return '';
  return pinKey(new URL(url).hostname);
}

function isLoopbackLiteral(host: string): boolean {
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const v4 = host.startsWith('::ffff:') ? host.slice('::ffff:'.length) : host;
  return isIP(v4) === 4 && v4.startsWith('127.');
}

/** `true` for a loopback literal, `localhost`, or a name pinned to a loopback address. */
function isLoopbackHost(url: string, pins: ReadonlyMap<string, string>): boolean {
  const host = hostnameOf(url);
  if (host === '') return false;
  if (isLoopbackLiteral(host) || host === 'localhost') return true;
  const pinned = pins.get(host);
  return pinned !== undefined && isLoopbackLiteral(pinned.toLowerCase());
}

function hostPinMap(pins: Readonly<Record<string, string>> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const [host, address] of Object.entries(pins ?? {})) {
    if (isIP(address) === 0) throw new Error(`not a host pin: ${host} -> ${address}`);
    map.set(pinKey(host), address);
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
  const gate = options.dispatchGate;
  const followRedirects = options.followRedirects !== false;
  const allowWebSockets = options.allowWebSockets !== false;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const resolveHost =
    options.resolveHost ??
    ((hostname: string) => dnsLookup(hostname, { all: true, order: 'verbatim' }));
  const lifetime = new AbortController();
  const lifetimeSignal =
    options.signal === undefined
      ? lifetime.signal
      : AbortSignal.any([options.signal, lifetime.signal]);
  const inFlight = new Set<Promise<unknown>>();
  const blocked: BlockedRequest[] = [];
  const full = new WeakMap<BlockedRequest, { url: string; redirectTo?: string; status?: number }>();
  let disposed = false;
  await context.addInitScript(
    documentHardeningScript({ peerNetworking: options.disablePeerNetworking !== true }),
  );

  /** Logs `entry`; `url` and `redirectTo` are the raw URLs, prepared for the log here. */
  const record = (entry: Omit<BlockedRequest, 't' | 'severity'>, status?: number): void => {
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
      ...(status === undefined ? {} : { status }),
    });
    blocked.push(logged);
    onBlocked?.(logged);
  };

  const block = async (
    route: Route,
    req: Request,
    reason: BlockedReason,
    redirectTo?: string,
    status?: number,
  ): Promise<void> => {
    record(
      {
        url: req.url(),
        origin: destinationOrigin(req.url()),
        method: req.method(),
        resourceType: req.resourceType(),
        reason,
        ...(redirectTo === undefined ? {} : { redirectTo }),
      },
      status,
    );
    await route.abort('blockedbyclient');
  };

  /** Tracks a request the policy runs itself, so `dispose` can wait for it. */
  const track = <T>(promise: Promise<T>): Promise<T> => {
    inFlight.add(promise);
    void promise.finally(() => inFlight.delete(promise)).catch(() => undefined);
    return promise;
  };

  /**
   * The verified addresses a `loopbackOnly` hop may connect to, in order: the literal itself,
   * the pin, or the addresses of a name whose every resolved address is loopback. Null refuses
   * the hop.
   */
  const loopbackAddresses = async (url: string): Promise<readonly string[] | null> => {
    const host = hostnameOf(url);
    if (host === '') return null;
    if (isIP(host) !== 0) return isLoopbackLiteral(host) ? [host] : null;
    const pinned = pins.get(host);
    if (pinned !== undefined) return isLoopbackLiteral(pinned.toLowerCase()) ? [pinned] : null;
    if (host !== 'localhost') return null;
    const addresses = await resolveHost(host).catch(() => []);
    if (addresses.length === 0) return null;
    if (addresses.some((a) => !isLoopbackLiteral(a.address.toLowerCase()))) return null;
    return [...new Set(addresses.map((a) => a.address))];
  };

  const isAllowed = (url: string): boolean =>
    (originSet.has(url) || (allowlist?.has(url) ?? false)) &&
    (!loopbackOnly || isLoopbackHost(url, pins));

  /**
   * A hop fetched from a verified address (a pinned host, or every hop of a `loopbackOnly`
   * context) with the name in `Host`: one connection to that address only, bound to the policy's
   * lifetime and the hop timeout, the body refused beyond `maxResponseBytes` while it is read,
   * and the connection pool closed before the hop returns.
   */
  const fetchPinned = async (hop: Hop, address: string, origin: boolean): Promise<HopResult> => {
    const target = new URL(hop.url);
    const host = target.host;
    const servername = hostnameOf(hop.url);
    target.hostname = isIP(address) === 6 ? `[${address}]` : address;
    const headers = origin
      ? withoutHeaders(hop.headers, new Set([...HOP_HEADERS, 'cookie', 'cookie2']))
      : externalHeaders(hop.headers);
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === 'accept-encoding') Reflect.deleteProperty(headers, name);
    }
    headers['host'] = host;
    headers['accept-encoding'] = 'identity';
    if (origin) {
      const cookie = cookieHeader(await context.cookies(hop.url));
      if (cookie !== undefined) headers['cookie'] = cookie;
    }
    const agent = new Agent({
      connect: {
        timeout,
        ...(target.protocol === 'https:' && isIP(servername) === 0 ? { servername } : {}),
      },
    });
    const signal = AbortSignal.any([lifetimeSignal, AbortSignal.timeout(timeout)]);
    const run = async (): Promise<HopResult> => {
      try {
        const response = await undiciRequest(target, {
          dispatcher: agent,
          method: hop.method,
          headers,
          ...(origin && hop.body !== null ? { body: hop.body } : {}),
          signal,
        });
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response.body as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > maxResponseBytes) {
            response.body.destroy();
            throw new Error('Response larger than the policy cap');
          }
          chunks.push(chunk);
        }
        const setCookies: string[] = [];
        const flat: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value === undefined) continue;
          const values = Array.isArray(value) ? value : [value];
          if (name.toLowerCase() === 'set-cookie') setCookies.push(...values);
          flat[name] = values.join(name.toLowerCase() === 'set-cookie' ? '\n' : ', ');
        }
        if (origin) await storeCookies(hop.url, setCookies);
        return {
          kind: 'buffered',
          status: response.statusCode,
          headers: withoutHeaders(
            flat,
            origin ? RAW_DROPPED_RESPONSE_HEADERS : RAW_CREDENTIAL_FREE_DROPPED_RESPONSE_HEADERS,
          ),
          body: Buffer.concat(chunks, size),
        };
      } finally {
        await agent.destroy().catch(() => undefined);
      }
    };
    return track(run());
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

  const fetchHop = async (
    route: Route,
    hop: Hop,
    first: boolean,
    verified: readonly string[] | null,
  ): Promise<HopResult> => {
    if (verified !== null) {
      // Each verified address in turn; only a refused connection moves on to the next one.
      for (const [index, candidate] of verified.entries()) {
        try {
          return await fetchPinned(hop, candidate, originSet.has(hop.url));
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code !== 'ECONNREFUSED' || index === verified.length - 1) throw error;
        }
      }
    }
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
    // Allowlisted but outside the OriginSet: a fresh context with no cookies and no credentials,
    // disposed (cancelling the fetch) when the policy's lifetime ends.
    const api = await playwrightRequest.newContext();
    const cancel = (): void => {
      void api.dispose().catch(() => undefined);
    };
    lifetimeSignal.addEventListener('abort', cancel, { once: true });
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
      lifetimeSignal.removeEventListener('abort', cancel);
      await api.dispose().catch(() => undefined);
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
      // Speculation rules run outside the route handlers (document-hardening.ts).
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'speculation-rules') Reflect.deleteProperty(headers, name);
      }
      const isDocument = navigation || req.resourceType() === 'document';
      if (isDocument) {
        const csp = headers['content-security-policy'];
        headers['content-security-policy'] =
          csp === undefined ? WORKER_CSP : `${csp}, ${WORKER_CSP}`;
      }
      let rewritten: Buffer | null = null;
      if (isDocument && isMarkup(headers['content-type'])) {
        // An origin response's body() is decoded; a buffered one may still carry its encoding.
        const body =
          result.kind === 'origin'
            ? await result.response.body()
            : decodeContent(result.body, headers['content-encoding'], maxResponseBytes);
        if (body === null) {
          await route.abort('failed');
          return;
        }
        const hardened = hardenDocumentBody(body, headers['content-type']);
        if (hardened.kind === 'rewritten') {
          rewritten = hardened.body;
          if (hardened.contentType !== undefined) headers['content-type'] = hardened.contentType;
        } else if (result.kind === 'buffered' && body !== result.body) {
          rewritten = body;
        }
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
      if (rewritten !== null) {
        const status = statusOf(result);
        await route.fulfill({
          status,
          headers: withoutHeaders(headers, DECODED_FRAMING_HEADERS),
          body: rewritten,
        });
      } else if (result.kind === 'origin') {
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
    let page: Page | null;
    try {
      page = req.frame().page();
    } catch {
      // Requests without a frame (workers) have no page.
      page = null;
    }
    for (let redirects = 0; ; redirects += 1) {
      const guarded: GuardedRequest = {
        method: hop.method.toUpperCase(),
        url: hop.url,
        resourceType: req.resourceType(),
        isNavigation: req.isNavigationRequest(),
        page,
      };
      if (guard !== undefined && !guard(guarded)) {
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
      let verified: readonly string[] | null = null;
      if (loopbackOnly) {
        verified = await loopbackAddresses(hop.url);
        if (verified === null) {
          await block(route, req, 'origin_not_allowed', redirects === 0 ? undefined : hop.url);
          return;
        }
      }
      const releaseHop = gate === undefined ? () => undefined : await gate(guarded);
      if (releaseHop === null) {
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
        result = await fetchHop(route, hop, redirects === 0, verified);
      } catch {
        await route.abort('failed');
        return;
      } finally {
        releaseHop();
      }
      const location = locationOf(result);
      if (!isRedirect(statusOf(result)) || location === undefined) {
        await finish(route, req, result, hop, redirects > 0, originHeader);
        return;
      }
      await release(result);
      const target = URL.canParse(location, hop.url) ? new URL(location, hop.url).href : null;
      const status = statusOf(result);
      if (target === null || !isAllowed(target)) {
        await block(route, req, 'redirect_not_allowed', target ?? location, status);
        return;
      }
      if (req.isNavigationRequest() || !followRedirects) {
        // Never handed to the browser (its next request would not be routed) and never replaced
        // by the target's response (that would commit it under this URL's origin). Contexts that
        // do not follow redirects stop every request here.
        await block(route, req, 'redirect_not_replayable', target, status);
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
      if (allowWebSockets && originSet.has(url) && (!loopbackOnly || isLoopbackHost(url, pins))) {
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
    async dispose(): Promise<void> {
      disposed = true;
      lifetime.abort();
      await Promise.allSettled([...inFlight]);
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
