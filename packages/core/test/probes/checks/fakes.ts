// Fake probe handles for the check tests: an in-memory app answers GETs, a fake browser logs in
// and out, and a budget counts requests per probe. Nothing touches the network.

import type { ProbeId } from '@verdict/shared';
import { createProbeExchange, PROBE_CAPS, redactProbeText } from '../../../src/probes/limits.js';
import { buildProbeSurface, type SurfaceCrawlPage } from '../../../src/probes/surface.js';
import {
  ProbeRefusedError,
  type ProbeBrowser,
  type ProbeCheckContext,
  type ProbeGetOptions,
  type ProbeIdentity,
  type ProbeLoginAction,
  type ProbeLoginAttempt,
  type ProbeLogoutAction,
  type ProbeRateLimitBrowser,
  type ProbeResponse,
  type ProbeSession,
  type ProbeSurface,
  type RedactedText,
} from '../../../src/probes/types.js';
import type { LoginSpec } from '../../../src/auth/bootstrap.js';
import { createRedactor } from '../../../src/security/redactor.js';

export const ORIGIN = 'http://127.0.0.1:3400';
export const redactor = createRedactor({ dynamicSecrets: [] });

export interface FakeReply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Duration reported for a synthetic login attempt. */
  readonly durationMs?: number;
}

/** Answers one GET; `session` is the fake session id or null (anonymous). */
export type FakeApp = (url: URL, session: string | null) => FakeReply;

export const html = (body: string, status = 200, title = 'Page'): FakeReply => ({
  status,
  headers: { 'content-type': 'text/html; charset=utf-8' },
  body: `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`,
});

export const json = (value: unknown, status = 200): FakeReply => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
});

export const redirectTo = (location: string, status = 302): FakeReply => ({
  status,
  headers: { location },
});

export function fakeResponse(
  probe: ProbeId,
  url: URL,
  reply: FakeReply,
  durationMs = 5,
): ProbeResponse {
  const headers = reply.headers ?? {};
  const body = reply.status >= 300 && reply.status < 400 ? '' : (reply.body ?? '');
  const location =
    reply.status >= 300 && reply.status < 400 && headers['location'] !== undefined
      ? new URL(headers['location'], url).href
      : null;
  return {
    status: reply.status,
    headers,
    location,
    text: () => body,
    durationMs,
    exchange: createProbeExchange(
      { probe, method: 'GET', url: url.href, status: reply.status, headers, body, durationMs },
      redactor,
    ),
  };
}

export function session(id: string, origin = ORIGIN): ProbeSession {
  return { id, origin } as unknown as ProbeSession;
}

export function surfaceOf(input: {
  readonly pages?: readonly SurfaceCrawlPage[];
  readonly routes?: readonly string[];
  readonly loginSpec?: LoginSpec | null;
  readonly hasCredentials?: boolean;
  readonly authenticated?: boolean;
}): ProbeSurface {
  return buildProbeSurface({
    origins: [ORIGIN],
    pages: input.pages ?? [],
    authenticated: input.authenticated ?? true,
    routes: input.routes ?? [],
    loginSpec: input.loginSpec ?? null,
    hasCredentials: input.hasCredentials ?? false,
  });
}

export const LOGIN_SPEC: LoginSpec = {
  baseUrl: ORIGIN,
  path: '/login',
  username: { by: 'label', text: 'Email' },
  password: { by: 'label', text: 'Password' },
};

export function crawlPage(url: string, extra: Partial<SurfaceCrawlPage> = {}): SurfaceCrawlPage {
  return { url, status: 200, title: null, ...extra };
}

export function queryLink(url: string): NonNullable<SurfaceCrawlPage['queryLinks']>[number] {
  const parsed = new URL(url);
  return { url, pageUrl: `${ORIGIN}/`, params: [...new Set(parsed.searchParams.keys())] };
}

export interface FakeBrowserOptions {
  /** The text that names the logged-in user. */
  readonly user?: string;
  readonly loginFails?: 'no_credentials' | 'no_login_page' | 'login_failed';
  /** Called when the browser logs the session out. */
  readonly onLogout?: (sessionId: string) => void;
  readonly logoutActions?: number;
  /** The logout does not complete. */
  readonly logoutFails?: boolean;
  readonly attempt?: (index: number) => FakeReply;
}

export interface Harness<P extends ProbeId> {
  readonly context: ProbeCheckContext<P>;
  /** URLs requested, in order (`GET <href> [session]`). */
  readonly requests: string[];
  readonly logins: { count: number };
  readonly attempts: { count: number };
  readonly logs: string[];
  readonly abort: AbortController;
}

export function harness<P extends ProbeId>(
  probe: P,
  input: {
    readonly surface: ProbeSurface;
    readonly app: FakeApp;
    readonly browser?: FakeBrowserOptions | null;
    readonly cap?: number;
    /** URLs whose request fails in transport (no response). */
    readonly transportFails?: (url: URL) => boolean;
  },
): Harness<P> {
  const requests: string[] = [];
  const logs: string[] = [];
  const logins = { count: 0 };
  const attempts = { count: 0 };
  const abort = new AbortController();
  const cap = input.cap ?? PROBE_CAPS[probe];
  let used = 0;
  let nonce = 0;
  const debit = (): void => {
    if (used >= cap) throw new ProbeRefusedError('budget', 'spent');
    used += 1;
  };

  const http = {
    get(url: string, options?: ProbeGetOptions): Promise<ProbeResponse> {
      const parsed = new URL(url);
      if (parsed.origin !== ORIGIN) {
        return Promise.reject(new ProbeRefusedError('not_in_origin_set', 'out of scope'));
      }
      debit();
      if (input.transportFails?.(parsed) === true) {
        return Promise.reject(new Error('connect ECONNREFUSED'));
      }
      const sid = options?.session?.id ?? null;
      requests.push(`GET ${parsed.href}${sid === null ? '' : ` [${sid}]`}`);
      return Promise.resolve(fakeResponse(probe, parsed, input.app(parsed, sid)));
    },
  };

  const options = input.browser;
  let browser: ProbeRateLimitBrowser | null = null;
  if (options !== null && options !== undefined) {
    const loginAction = {
      id: 'login',
      origin: ORIGIN,
      target: `${ORIGIN}/login`,
    } as unknown as ProbeLoginAction;
    const logoutAction = {
      id: 'logout',
      origin: ORIGIN,
      target: `${ORIGIN}/logout`,
      via: 'form',
      method: 'POST',
    } as unknown as ProbeLogoutAction;
    const user = options.user ?? 'alice@example.test';
    const identity: ProbeIdentity = { mentions: (text) => text.includes(user) };
    browser = {
      loginAction: () => loginAction,
      logoutActions: () => (options.logoutActions === 0 ? [] : [logoutAction]),
      login: () => {
        debit();
        logins.count += 1;
        if (options.loginFails !== undefined) {
          return Promise.resolve({ ok: false, reason: options.loginFails });
        }
        return Promise.resolve({
          ok: true,
          session: session(`s${String(logins.count)}`),
          identity,
        });
      },
      logout: (current) => {
        debit();
        options.onLogout?.(current.id);
        if (options.logoutFails === true) {
          return Promise.resolve({ ok: false, reason: 'no_logout' });
        }
        return Promise.resolve({ ok: true, exchange: null });
      },
      attemptSyntheticLogin: (): Promise<ProbeLoginAttempt> => {
        debit();
        attempts.count += 1;
        const reply = options.attempt?.(attempts.count) ?? html('Invalid email or password.', 401);
        const response = fakeResponse(
          probe,
          new URL(`${ORIGIN}/login`),
          reply,
          reply.durationMs ?? 5,
        );
        return Promise.resolve({
          status: response.status,
          headers: response.headers,
          text: () => response.text(),
          durationMs: response.durationMs,
          exchange: response.exchange,
        });
      },
    };
  }

  const context: ProbeCheckContext<P> = {
    probe,
    surface: input.surface,
    scope: {
      origins: [ORIGIN],
      decisions: [],
      hostPins: {},
      has: (url) => new URL(url).origin === ORIGIN,
      assertTarget: (url) => new URL(url),
    },
    http,
    browser,
    budget: {
      used: () => used,
      remaining: () => Math.max(0, cap - used),
      remainingMs: () => 60_000,
      signal: abort.signal,
    },
    nonce: () => {
      nonce += 1;
      return nonce.toString(16).padStart(12, '0');
    },
    redact: (text, maxChars) => redactProbeText(text, redactor, maxChars),
    exchange: (record) => createProbeExchange(record, redactor),
    log: (_level, text: RedactedText) => {
      logs.push(text);
    },
  };
  return { context, requests, logins, attempts, logs, abort };
}

export type { ProbeBrowser };
