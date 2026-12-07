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
import { createRedactor, type RedactionStream, type Redactor } from '../security/redactor.js';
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
// Redaction of run-time secrets

/** Shortest cookie value or generated secret masked in exchanges (shorter ones are not secret). */
export const PROBE_SECRET_MIN_CHARS = 6;

/**
 * Limits on the cookie values responses set that join the redactor: per response and per run. An
 * app answering every probe with hundreds of fresh cookies would otherwise grow the matcher
 * without bound. Session cookies and generated passwords (`add`) are never limited.
 */
export const PROBE_RESPONSE_SECRET_LIMITS = { perResponse: 64, perRun: 512 } as const;

/**
 * The run's redactor plus the secrets the probes learn while they run: session cookie values and
 * the synthetic user's passwords (`add`), and the cookie values responses set
 * (`addResponseValues`, limited). They are registered before the response that may echo them is
 * turned into an exchange. The matcher is rebuilt once, at the next redaction, however many
 * values were added since.
 */
export interface ProbeRedactor extends Redactor {
  add(secret: string): void;
  addResponseValues(values: readonly string[]): void;
}

export function createProbeRedactor(base: Redactor): ProbeRedactor {
  const secrets = new Set<string>();
  let responseValues = 0;
  let extra: Redactor | null = null;
  let dirty = false;
  const register = (secret: string): boolean => {
    if (secret.length < PROBE_SECRET_MIN_CHARS || secrets.has(secret)) return false;
    secrets.add(secret);
    for (const form of [
      encodeURIComponent(secret),
      new URLSearchParams({ v: secret }).toString().slice(2),
    ]) {
      if (form.length >= PROBE_SECRET_MIN_CHARS) secrets.add(form);
    }
    dirty = true;
    return true;
  };
  const current = (): Redactor | null => {
    if (dirty) {
      extra = createRedactor({ dynamicSecrets: [...secrets] });
      dirty = false;
    }
    return extra;
  };
  return {
    add(secret): void {
      register(secret);
    },
    addResponseValues(values): void {
      let taken = 0;
      for (const value of values) {
        if (
          taken >= PROBE_RESPONSE_SECRET_LIMITS.perResponse ||
          responseValues >= PROBE_RESPONSE_SECRET_LIMITS.perRun
        ) {
          return;
        }
        if (register(value)) {
          taken += 1;
          responseValues += 1;
        }
      }
    },
    redact: (text) => {
      const matcher = current();
      return base.redact(matcher === null ? text : matcher.redact(text));
    },
    stream(): RedactionStream {
      const outer = base.stream();
      const inner = current()?.stream() ?? null;
      return {
        push: (chunk) => outer.push(inner === null ? chunk : inner.push(chunk)),
        end: () => (inner === null ? '' : outer.push(inner.end())) + outer.end(),
      };
    },
  };
}

function asProbeRedactor(redactor: Redactor): ProbeRedactor {
  return 'add' in redactor && typeof redactor.add === 'function'
    ? (redactor as ProbeRedactor)
    : createProbeRedactor(redactor);
}

/** Cookie values a `set-cookie` header (or several, joined by ", " or newlines) sets. */
export function setCookieValues(header: string | undefined): string[] {
  if (header === undefined) return [];
  return header
    .split(/\n|,(?=\s*[^;=\s,]+=)/)
    .map((part) => part.split(';')[0] ?? '')
    .map((pair) => pair.slice(pair.indexOf('=') + 1).trim())
    .filter((value) => value !== '');
}

// ---------------------------------------------------------------------------------------------
// One probe request in flight

/** Serialises every probe request of a run: the HTTP client's and each browser hop. */
export interface ProbeDispatcher {
  /** Resolves with a release function once no other probe request is in flight. */
  acquire(): Promise<() => void>;
}

export function createProbeDispatcher(): ProbeDispatcher {
  let tail: Promise<void> = Promise.resolve();
  return {
    acquire(): Promise<() => void> {
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = tail.then(() => {
        let done = false;
        return (): void => {
          if (done) return;
          done = true;
          release();
        };
      });
      tail = tail.then(() => held);
      return ready;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Sessions

/** A cookie of a probe session snapshot, with the attributes it was set with. */
export interface ProbeSessionCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  /** Epoch seconds; -1 for a session cookie. */
  readonly expires: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: 'Strict' | 'Lax' | 'None';
}

/**
 * Holds the cookie snapshots behind the opaque `ProbeSession` handles. Only the probe client and
 * browser hold a vault; a session is usable only on the canonical origin it was issued for, and
 * its cookie values are registered with the probe redactor when it is issued.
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
   * was issued by this vault and `url` is on the session's canonical origin. Cookie attributes
   * apply as in a browser (path, `Secure`, host).
   */
  cookieHeader(session: ProbeSession, url: URL): string | undefined;
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (cookiePath === '' || cookiePath === '/' || cookiePath === requestPath) return true;
  const prefix = cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`;
  return requestPath.startsWith(prefix);
}

function domainMatches(domain: string, hostname: string): boolean {
  const cookieDomain = domain.replace(/^\./, '').toLowerCase();
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === cookieDomain || host.endsWith(`.${cookieDomain}`);
}

export function createProbeSessionVault(secrets?: {
  add(secret: string): void;
}): ProbeSessionVault {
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
      for (const cookie of cookies) secrets?.add(cookie.value);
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
      const matching = entry.cookies.filter(
        (c) =>
          pathMatches(c.path, url.pathname) &&
          domainMatches(c.domain, url.hostname) &&
          (!c.secure || url.protocol === 'https:'),
      );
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
  /** A `ProbeRedactor` shares its run-time secrets with the browser; any redactor is wrapped. */
  readonly redactor: Redactor;
  readonly sessions: ProbeSessionVault;
  /** Shared with the probe browser so one probe request is in flight run-wide. */
  readonly dispatcher?: ProbeDispatcher;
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
  const { scope, budget, sessions } = options;
  const redactor = asProbeRedactor(options.redactor);
  const dispatcher = options.dispatcher ?? createProbeDispatcher();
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
    const release = await dispatcher.acquire();
    let response: Awaited<ReturnType<SafeHttpClient['request']>>;
    const started = performance.now();
    try {
      budget.debit(probe, 'http');
      response = await client.request({
        url,
        method,
        headers,
        redirect: 'manual',
        truncate: true,
        signal: budget.signal,
        timeoutMs: PROBE_LIMITS.requestTimeoutMs,
        maxResponseBytes: PROBE_LIMITS.maxResponseBytes,
      });
    } finally {
      release();
    }
    const durationMs = performance.now() - started;
    // Cookies this response sets are secrets before anything of it is recorded.
    redactor.addResponseValues(setCookieValues(response.headers['set-cookie']));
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
        get: (url, getOptions = {}) => send(probe, url, getOptions),
      };
    },
    close: () => client.close(),
  };
}
