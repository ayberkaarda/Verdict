// The probe HTTP client (SPEC §9.7). Every request runs the scope check and the budget debit first,
// carries the probe identification headers and goes through a SafeHttpClient limited to the
// scope's origins, loopback only, GET/HEAD, with redirects never followed. A probe session's
// cookies are held here, bound to the origin they were captured on, and attached only to a
// request on that exact origin; checks hold an opaque handle. Traffic leaves this module only as
// redacted, capped `ProbeExchange` records.

import { randomUUID } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { canonicalProbeOrigin, type ProbeId } from '@verdict/shared';
import {
  SafeHttpClient,
  type HostResolver,
  type SafeHttpConnectorFactory,
} from '../network/safe-http-client.js';
import { OriginSet } from '../network/origin-set.js';
import type { Redactor } from '../security/redactor.js';
import { ENGINE_VERSION } from '../version.js';
import {
  createProbeExchange,
  PROBE_HEADER,
  PROBE_LIMITS,
  PROBE_USER_AGENT_PREFIX,
} from './limits.js';
import {
  ProbeRefusedError,
  type ProbeBudget,
  type ProbeGetOptions,
  type ProbeHttp,
  type ProbeResponse,
  type ProbeScope,
  type ProbeSession,
} from './types.js';

/** The identification headers of every probe request. */
export function probeHeaders(
  probe: ProbeId,
  engineVersion: string = ENGINE_VERSION,
): Record<string, string> {
  return {
    'user-agent': `${PROBE_USER_AGENT_PREFIX}${engineVersion}`,
    [PROBE_HEADER]: probe,
  };
}

// ---------------------------------------------------------------------------------------------
// Sessions

/** A cookie of a probe session snapshot. */
export interface ProbeSessionCookie {
  readonly name: string;
  readonly value: string;
  readonly path: string;
}

/**
 * Holds the cookie snapshots behind the opaque `ProbeSession` handles. Only the probe client and
 * browser hold a vault; a session is usable only on the canonical origin it was issued for.
 */
export interface ProbeSessionVault {
  issue(origin: string, cookies: readonly ProbeSessionCookie[]): ProbeSession;
  /**
   * The snapshot of a session issued by this vault; throws `ProbeRefusedError('session_origin')`
   * for a foreign handle.
   */
  cookies(session: ProbeSession): readonly ProbeSessionCookie[];
  /**
   * The `Cookie` header for `url`; throws `ProbeRefusedError('session_origin')` unless the session
   * was issued by this vault and `url` is on the session's canonical origin.
   */
  cookieHeader(session: ProbeSession, url: URL): string | undefined;
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (cookiePath === '' || cookiePath === '/' || cookiePath === requestPath) return true;
  const prefix = cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`;
  return requestPath.startsWith(prefix);
}

export function createProbeSessionVault(): ProbeSessionVault {
  const store = new WeakMap<ProbeSession, { origin: string; cookies: ProbeSessionCookie[] }>();
  const lookup = (session: ProbeSession): { origin: string; cookies: ProbeSessionCookie[] } => {
    const entry = store.get(session);
    if (entry === undefined) {
      throw new ProbeRefusedError('session_origin', 'The session was not issued by this run');
    }
    return entry;
  };
  return {
    issue(origin, cookies): ProbeSession {
      const canonical = canonicalProbeOrigin(origin);
      if (canonical === null) throw new RangeError('A probe session needs an http(s) origin');
      const session = Object.freeze({ id: randomUUID(), origin: canonical }) as ProbeSession;
      store.set(session, { origin: canonical, cookies: cookies.map((c) => ({ ...c })) });
      return session;
    },
    cookies: (session) => lookup(session).cookies,
    cookieHeader(session, url): string | undefined {
      const entry = lookup(session);
      if (canonicalProbeOrigin(url.href) !== entry.origin || session.origin !== entry.origin) {
        throw new ProbeRefusedError('session_origin', 'The session belongs to another origin');
      }
      const matching = entry.cookies.filter((c) => pathMatches(c.path, url.pathname));
      if (matching.length === 0) return undefined;
      return matching.map((c) => `${c.name}=${c.value}`).join('; ');
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Response headers

const SECRET_HEADERS = new Set(['set-cookie', 'set-cookie2', 'cookie', 'cookie2', 'authorization']);

/** Lower-case response headers without the cookie and credential headers. */
export function withoutSecretHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined || SECRET_HEADERS.has(lower)) continue;
    result[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// The probe SafeHttpClient

export interface ProbeNetworkOptions {
  /** Resolves host names; pinned names never reach it. Injectable for tests. */
  readonly resolveHost?: HostResolver;
  /** Opens raw connections; injectable for tests. */
  readonly createConnector?: SafeHttpConnectorFactory;
}

/**
 * The SafeHttpClient of the probes (second enforcement layer): only `origins`, loopback only
 * (connected address checked), GET and HEAD, the caller's `Cookie` header kept. A name in
 * `hostPins` resolves to its pinned address only.
 */
export function createProbeSafeHttpClient(
  input: {
    readonly origins: readonly string[];
    readonly hostPins: Readonly<Record<string, string>>;
  } & ProbeNetworkOptions,
): SafeHttpClient {
  const pins = new Map(
    Object.entries(input.hostPins).map(([name, address]) => [name.toLowerCase(), address]),
  );
  const fallback = input.resolveHost;
  const resolveHost: HostResolver | undefined =
    pins.size === 0 && fallback === undefined
      ? undefined
      : async (hostname): Promise<readonly LookupAddress[]> => {
          const pinned = pins.get(hostname.toLowerCase().replace(/\.$/, ''));
          if (pinned !== undefined) {
            const family = isIP(pinned);
            return [{ address: pinned, family: family === 6 ? 6 : 4 }];
          }
          if (fallback !== undefined) return fallback(hostname);
          const { lookup } = await import('node:dns/promises');
          return lookup(hostname, { all: true, order: 'verbatim' });
        };
  return new SafeHttpClient({
    allowedOrigins: new OriginSet(input.origins),
    loopbackOnly: true,
    allowedMethods: ['GET', 'HEAD'],
    allowCookieHeader: true,
    maxResponseBytes: PROBE_LIMITS.maxResponseBytes,
    timeoutMs: PROBE_LIMITS.requestTimeoutMs,
    maxRedirects: 0,
    ...(resolveHost === undefined ? {} : { resolveHost }),
    ...(input.createConnector === undefined ? {} : { createConnector: input.createConnector }),
  });
}

// ---------------------------------------------------------------------------------------------
// ProbeHttp

export interface ProbeHttpOptions extends ProbeNetworkOptions {
  readonly scope: ProbeScope;
  readonly budget: ProbeBudget;
  readonly redactor: Redactor;
  readonly sessions: ProbeSessionVault;
  /** Defaults to `ENGINE_VERSION`. */
  readonly engineVersion?: string;
  /** Replaces the probe SafeHttpClient (tests of a single layer). */
  readonly client?: SafeHttpClient;
}

/** The probe HTTP client of a run; `forProbe` hands out handles charged to one probe. */
export interface ProbeHttpPool {
  forProbe(probe: ProbeId): ProbeHttp;
  close(): Promise<void>;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Creates the probe HTTP client (plan §1.3, first and second layer). */
export function createProbeHttp(options: ProbeHttpOptions): ProbeHttpPool {
  const { scope, budget, redactor, sessions } = options;
  const client =
    options.client ??
    createProbeSafeHttpClient({
      origins: scope.origins,
      hostPins: scope.hostPins,
      ...(options.resolveHost === undefined ? {} : { resolveHost: options.resolveHost }),
      ...(options.createConnector === undefined
        ? {}
        : { createConnector: options.createConnector }),
    });
  // One probe request in flight at a time.
  let queue: Promise<unknown> = Promise.resolve();

  const send = async (
    probe: ProbeId,
    target: string,
    getOptions: ProbeGetOptions,
  ): Promise<ProbeResponse> => {
    const method = getOptions.method ?? 'GET';
    // Checked at run time too: a caller outside the type system may pass any method.
    const requested: string = method;
    if (requested !== 'GET' && requested !== 'HEAD') {
      throw new ProbeRefusedError('method_not_allowed', 'The probe HTTP client sends GET and HEAD');
    }
    const url = scope.assertTarget(target, method);
    const headers = probeHeaders(probe, options.engineVersion);
    // Bound before anything is charged or sent: a session never leaves its origin.
    if (getOptions.session !== undefined) {
      const cookie = sessions.cookieHeader(getOptions.session, url);
      if (cookie !== undefined) headers['cookie'] = cookie;
    }
    headers['accept-encoding'] = 'identity';
    budget.debit(probe, 'http');
    const started = performance.now();
    const response = await client.request({
      url,
      method,
      headers,
      redirect: 'manual',
      truncate: true,
      signal: budget.signal,
      timeoutMs: PROBE_LIMITS.requestTimeoutMs,
      maxResponseBytes: PROBE_LIMITS.maxResponseBytes,
    });
    const durationMs = performance.now() - started;
    const visible = withoutSecretHeaders(response.headers);
    const rawLocation = visible['location'];
    const location =
      REDIRECTS.has(response.status) &&
      rawLocation !== undefined &&
      URL.canParse(rawLocation, url.href)
        ? new URL(rawLocation, url.href).href
        : null;
    const text = response.text();
    const exchange = createProbeExchange(
      {
        probe,
        method,
        url: url.href,
        status: response.status,
        headers: visible,
        body: text,
        durationMs,
      },
      redactor,
    );
    return {
      status: response.status,
      headers: visible,
      location,
      text: () => text,
      durationMs,
      exchange,
    };
  };

  return {
    forProbe(probe): ProbeHttp {
      return {
        get(url, getOptions = {}): Promise<ProbeResponse> {
          const next = queue.then(
            () => send(probe, url, getOptions),
            () => send(probe, url, getOptions),
          );
          queue = next.catch(() => undefined);
          return next;
        },
      };
    },
    close: () => client.close(),
  };
}
