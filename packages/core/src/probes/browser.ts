// The probe browser (SPEC §9.7). Every probe context is policed for one origin only (the login
// origin, so a session cookie never reaches another port of the same host), loopback only, with
// every hop fetched from a verified loopback address, charged to the probe's budget and
// serialised with the probe HTTP client at dispatch, no redirect followed (navigations and
// subresources stop at the first 3xx), no WebSocket, no WebRTC or WebTransport, and a request
// guard that refuses every method but GET and HEAD except one POST: the form navigation this
// module armed for one page, consumed when it is dispatched.
//
// Credentials are typed only after the page, the form, its method, its full action and its
// effective submitter were verified against the login action derived from the login spec and the
// surface. Checks get opaque, origin-bound session and action handles and an identity predicate,
// never a credential or a cookie. Session cookie values, cookies set on any response and the
// synthetic passwords join the probe redactor before a response becomes an exchange.

import { randomBytes, randomUUID } from 'node:crypto';
import { canonicalProbeOrigin, matchUrlPattern, type ProbeId } from '@verdict/shared';
import type { BrowserContext, Frame, Page, Response } from 'playwright';
import { resolveLocator, type LoginSpec } from '../auth/bootstrap.js';
import type { TestCredentials, TestCredentialSource } from '../auth/credentials.js';
import {
  createBrowserPool,
  type BrowserPool,
  type StorageState,
  type WithContextOptions,
} from '../browser/pool.js';
import type {
  GuardedRequest,
  NetworkDispatchGate,
  NetworkPolicy,
  NetworkPolicyOptions,
  NetworkRequestGuard,
} from '../network/network-policy.js';
import { OriginSet } from '../network/origin-set.js';
import { structuralUrl } from '../security/structural-key.js';
import type { Redactor } from '../security/redactor.js';
import {
  createProbeDispatcher,
  createProbeHttp,
  createProbeRedactor,
  createProbeSessionVault,
  probeHeaders,
  setCookieValues,
  withoutSecretHeaders,
  type ProbeDispatcher,
  type ProbeNetworkOptions,
  type ProbeRedactor,
  type ProbeSessionCookie,
  type ProbeSessionVault,
} from './client.js';
import { createProbeExchange, PROBE_LIMITS, redactProbeText } from './limits.js';
import {
  ProbeRefusedError,
  type CapturedSessionLink,
  type ProbeBrowser,
  type ProbeBudget,
  type ProbeClientFactory,
  type ProbeClients,
  type ProbeExchange,
  type ProbeHandles,
  type ProbeLoginAction,
  type ProbeLoginAttempt,
  type ProbeLoginResult,
  type ProbeLogoutAction,
  type ProbeLogoutResult,
  type ProbeMethod,
  type ProbeRateLimitBrowser,
  type ProbeScope,
  type ProbeScopeController,
  type ProbeSession,
  type ProbeSurface,
  type RedactedText,
} from './types.js';

/** Characters of visible page text an attempt keeps. */
const ATTEMPT_TEXT_CHARS = 8_192;

// ---------------------------------------------------------------------------------------------
// Request guard and dispatch gate

/** Arms exactly one form POST navigation of one page; the guard consumes it on dispatch. */
export interface ProbePostGate {
  arm(page: Page, actionUrl: string): void;
  disarm(): void;
  /** Consumes the armed POST when `request` is it; false otherwise. */
  take(request: GuardedRequest): boolean;
}

function withoutHash(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}

export function createProbePostGate(): ProbePostGate {
  let armed: { page: Page; url: string } | null = null;
  return {
    arm(page, actionUrl): void {
      armed = { page, url: withoutHash(actionUrl) };
    },
    disarm(): void {
      armed = null;
    },
    take(request): boolean {
      const current = armed;
      if (current === null) return false;
      if (
        request.page !== current.page ||
        !request.isNavigation ||
        request.resourceType !== 'document' ||
        !URL.canParse(request.url) ||
        withoutHash(request.url) !== current.url
      ) {
        return false;
      }
      armed = null;
      return true;
    },
  };
}

/**
 * The request guard of probe contexts (third layer): GET and HEAD pass, a POST passes only when
 * it is the armed form navigation and its target is a registered action of the scope.
 */
export function probeRequestGuard(scope: ProbeScope, posts?: ProbePostGate): NetworkRequestGuard {
  return (request) => {
    const upper = request.method.toUpperCase();
    if (upper === 'GET' || upper === 'HEAD') return true;
    if (upper !== 'POST' || posts === undefined) return false;
    try {
      scope.assertTarget(request.url, 'POST');
    } catch {
      return false;
    }
    return posts.take(request);
  };
}

/** Charges every hop to the probe and keeps one probe request in flight run-wide. */
export function probeDispatchGate(
  probe: ProbeId,
  budget: ProbeBudget,
  dispatcher: ProbeDispatcher,
): NetworkDispatchGate {
  return async (request) => {
    const release = await dispatcher.acquire();
    try {
      budget.debit(
        probe,
        request.isNavigation ? (request.method === 'POST' ? 'submit' : 'navigation') : 'http',
      );
    } catch {
      release();
      return null;
    }
    return release;
  };
}

/** The policed context options of a probe context limited to `origin`. */
export function probeContextOptions(input: {
  readonly scope: ProbeScope;
  readonly probe: ProbeId;
  /** The only origin the context may reach; defaults to every in-scope origin (tests). */
  readonly origin?: string;
  readonly budget?: ProbeBudget;
  readonly dispatcher?: ProbeDispatcher;
  readonly posts?: ProbePostGate;
  readonly signal: AbortSignal;
  readonly redactor: Redactor;
  readonly engineVersion?: string;
  readonly resolveHost?: NetworkPolicyOptions['resolveHost'];
  /** Replaces the request guard (tests of a single layer). */
  readonly requestGuard?: NetworkRequestGuard;
}): WithContextOptions {
  const { 'user-agent': userAgent, ...extra } = probeHeaders(input.probe, input.engineVersion);
  const origins = input.origin === undefined ? input.scope.origins : [input.origin];
  return {
    originSet: new OriginSet(origins.filter((origin) => input.scope.has(origin))),
    signal: input.signal,
    loopbackOnly: true,
    requestGuard: input.requestGuard ?? probeRequestGuard(input.scope, input.posts),
    ...(input.budget === undefined
      ? {}
      : {
          dispatchGate: probeDispatchGate(
            input.probe,
            input.budget,
            input.dispatcher ?? createProbeDispatcher(),
          ),
        }),
    followRedirects: false,
    allowWebSockets: false,
    disablePeerNetworking: true,
    maxResponseBytes: PROBE_LIMITS.maxResponseBytes,
    ...(input.resolveHost === undefined ? {} : { resolveHost: input.resolveHost }),
    extraHTTPHeaders: extra,
    ...(userAgent === undefined ? {} : { userAgent }),
    redact: (text) => input.redactor.redact(text),
  };
}

// ---------------------------------------------------------------------------------------------
// Helpers

function isFatal(error: unknown): boolean {
  if (error instanceof ProbeRefusedError) return true;
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/** Resolves once the page's main frame commits Chromium's error page (a blocked navigation). */
function watchErrorPage(page: Page): { committed: Promise<void>; dispose(): void } {
  let dispose = (): void => undefined;
  const committed = new Promise<void>((resolve) => {
    const onNavigated = (frame: Frame): void => {
      if (frame === page.mainFrame() && frame.url().startsWith('chrome-error:')) {
        dispose();
        resolve();
      }
    };
    page.on('framenavigated', onNavigated);
    dispose = () => {
      page.off('framenavigated', onNavigated);
    };
  });
  return { committed, dispose };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/** A document redirect the policy stopped for `url` (never followed). */
interface StoppedRedirect {
  readonly to: string;
  readonly status: number | null;
}

function stoppedRedirect(policy: NetworkPolicy, mark: number, url: string): StoppedRedirect | null {
  const wanted = withoutHash(url);
  for (const entry of policy.blocked.slice(mark)) {
    if (entry.resourceType !== 'document' || entry.reason !== 'redirect_not_replayable') continue;
    const full = policy.fullUrls(entry);
    if (full?.redirectTo === undefined || withoutHash(full.url) !== wanted) continue;
    return { to: full.redirectTo, status: full.status ?? null };
  }
  return null;
}

/** A context held open across calls until `release()`. */
interface HeldContext {
  readonly context: BrowserContext;
  readonly policy: NetworkPolicy;
  release(): void;
}

function holdContext(pool: BrowserPool, options: WithContextOptions): Promise<HeldContext> {
  return new Promise<HeldContext>((resolve, reject) => {
    let release = (): void => undefined;
    const released = new Promise<void>((done) => {
      release = done;
    });
    pool
      .withContext(async (context, policy) => {
        resolve({ context, policy, release });
        await released;
      }, options)
      .catch(reject);
  });
}

type PlaywrightCookie = Awaited<ReturnType<BrowserContext['cookies']>>[number];

function snapshotCookie(cookie: PlaywrightCookie): ProbeSessionCookie {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
  };
}

/** The storage state that restores a session snapshot with its cookie attributes. */
export function sessionStorageState(cookies: readonly ProbeSessionCookie[]): StorageState {
  return { cookies: cookies.map((cookie) => ({ ...cookie })), origins: [] };
}

function cookieKey(cookie: { name: string; domain: string; path: string }): string {
  return `${cookie.name}\n${cookie.domain}\n${cookie.path}`;
}

// ---------------------------------------------------------------------------------------------
// The probe browser

export interface ProbeBrowserOptions {
  readonly pool: BrowserPool;
  readonly scope: ProbeScopeController;
  readonly budget: ProbeBudget;
  readonly redactor: Redactor;
  readonly sessions: ProbeSessionVault;
  readonly surface: ProbeSurface;
  readonly loginSpec: LoginSpec | null;
  readonly credentials: TestCredentialSource | null;
  /** Shared with the probe HTTP client so one probe request is in flight run-wide. */
  readonly dispatcher?: ProbeDispatcher;
  readonly engineVersion?: string;
  /** Resolves `localhost` in probe contexts (injectable for tests). */
  readonly resolveHost?: NetworkPolicyOptions['resolveHost'];
}

/** The probe browser of a run; `forProbe` hands out handles charged to one probe. */
export interface ProbeBrowserPool {
  forProbe(probe: ProbeId): ProbeBrowser;
  /** The only handle that can send synthetic login attempts. */
  forRateLimit(): ProbeRateLimitBrowser;
  close(): Promise<void>;
}

interface VerifiedLogin {
  readonly handle: ProbeLoginAction;
  readonly pageUrl: string;
  /** The full action (without fragment) the login form must post to. */
  readonly action: string;
}

/** What the page says about the login form, read right before anything is typed. */
interface LiveLoginForm {
  readonly found: boolean;
  readonly sameForm: boolean;
  readonly method: string;
  readonly action: string;
  readonly target: string;
  readonly submitterOk: boolean;
}

/** Creates the probe browser over the run's browser pool. */
export function createProbeBrowser(options: ProbeBrowserOptions): ProbeBrowserPool {
  const { pool, scope, budget, sessions, loginSpec, surface } = options;
  const redactor: ProbeRedactor =
    'add' in options.redactor
      ? (options.redactor as ProbeRedactor)
      : createProbeRedactor(options.redactor);
  const dispatcher = options.dispatcher ?? createProbeDispatcher();
  const contextOptions = (
    probe: ProbeId,
    origin: string,
    posts: ProbePostGate,
  ): WithContextOptions =>
    probeContextOptions({
      scope,
      probe,
      origin,
      budget,
      dispatcher,
      posts,
      signal: budget.signal,
      redactor,
      ...(options.engineVersion === undefined ? {} : { engineVersion: options.engineVersion }),
      ...(options.resolveHost === undefined ? {} : { resolveHost: options.resolveHost }),
    });
  const target = (url: string): RedactedText =>
    redactProbeText(structuralUrl(url, redactor) ?? url, redactor, PROBE_LIMITS.exchangeUrlChars);

  // ---- verified actions (from the login spec and the surface, never from a check)

  const verifiedLogin = ((): VerifiedLogin | null => {
    if (loginSpec === null || !URL.canParse(loginSpec.path, loginSpec.baseUrl)) return null;
    const pageUrl = new URL(loginSpec.path, loginSpec.baseUrl).href;
    const origin = canonicalProbeOrigin(pageUrl);
    if (origin === null || !scope.has(pageUrl)) return null;
    const page = withoutHash(pageUrl);
    const form = surface.forms.find(
      (f) =>
        f.hasPassword &&
        f.method === 'POST' &&
        URL.canParse(f.pageUrl) &&
        URL.canParse(f.action) &&
        withoutHash(f.pageUrl) === page &&
        canonicalProbeOrigin(f.action) === origin,
    );
    // Without a captured form the login page is expected to post to itself.
    const action = withoutHash(form?.action ?? pageUrl);
    const handle = Object.freeze({
      id: randomUUID(),
      origin,
      target: target(action),
    }) as ProbeLoginAction;
    return { handle, pageUrl, action };
  })();

  const logoutLinks = new WeakMap<ProbeLogoutAction, CapturedSessionLink>();
  const logoutActions: readonly ProbeLogoutAction[] = surface.sessionLinks.flatMap((link) => {
    const origin = canonicalProbeOrigin(link.url);
    if (origin === null || !scope.has(link.url) || canonicalProbeOrigin(link.pageUrl) !== origin) {
      return [];
    }
    const handle = Object.freeze({
      id: randomUUID(),
      origin,
      target: target(link.url),
      via: link.via,
      method: link.method,
    }) as ProbeLogoutAction;
    logoutLinks.set(handle, link);
    return [handle];
  });

  // ---- page helpers

  const preparePage = async (context: BrowserContext): Promise<Page> => {
    const page = await context.newPage();
    page.setDefaultTimeout(PROBE_LIMITS.browserActionMs);
    page.setDefaultNavigationTimeout(PROBE_LIMITS.browserActionMs);
    return page;
  };

  const requireBudget = (probe: ProbeId): void => {
    if (budget.signal.aborted) {
      throw budget.signal.reason instanceof Error
        ? budget.signal.reason
        : new DOMException('The probe run was aborted', 'AbortError');
    }
    if (budget.remaining(probe) <= 0) {
      throw new ProbeRefusedError('budget', `The request budget of ${probe} is spent`);
    }
  };

  /** Every cookie the context holds joins the redactor before a response is recorded. */
  const registerJar = async (context: BrowserContext): Promise<void> => {
    for (const cookie of await context.cookies()) redactor.add(cookie.value);
  };

  /**
   * One navigation, never following a redirect: the policy charges it at dispatch and stops a
   * 3xx at its first hop; the stopped target is returned, not loaded.
   */
  const goto = async (
    page: Page,
    policy: NetworkPolicy,
    probe: ProbeId,
    url: string,
  ): Promise<{ response: Response | null; redirect: StoppedRedirect | null }> => {
    const checked = scope.assertTarget(url, 'GET');
    requireBudget(probe);
    const mark = policy.blocked.length;
    const errorPage = watchErrorPage(page);
    try {
      return { response: await page.goto(checked.href), redirect: null };
    } catch (error) {
      const redirect = stoppedRedirect(policy, mark, checked.href);
      if (redirect === null) {
        requireBudget(probe);
        throw error;
      }
      await Promise.race([errorPage.committed, delay(PROBE_LIMITS.browserActionMs)]);
      return { response: null, redirect };
    } finally {
      errorPage.dispose();
    }
  };

  /** The committed page is exactly on `origin` (URL and the document's own origin). */
  const onOrigin = async (page: Page, origin: string): Promise<boolean> => {
    const documentOrigin: unknown = await page.evaluate('location.origin').catch(() => null);
    return (
      URL.canParse(page.url()) &&
      canonicalProbeOrigin(page.url()) === origin &&
      typeof documentOrigin === 'string' &&
      canonicalProbeOrigin(documentOrigin) === origin
    );
  };

  /**
   * Reads the live login form: the username and password fields share one form, and the method,
   * full action and target that the effective submitter (the configured submit control, or the
   * form's default button for Enter) would use.
   */
  const readLoginForm = async (page: Page, spec: LoginSpec): Promise<LiveLoginForm> => {
    const password = resolveLocator(page, spec.password).first();
    const username = await resolveLocator(page, spec.username).first().elementHandle();
    const submitter =
      spec.submit === undefined
        ? null
        : await resolveLocator(page, spec.submit).first().elementHandle();
    try {
      return await password.evaluate(
        (el, [user, submit]) => {
          interface Control {
            form?: FormLike | null;
            type?: string;
            hasAttribute(name: string): boolean;
            formAction?: string;
            formMethod?: string;
            formTarget?: string;
          }
          interface FormLike {
            method: string;
            action: string;
            target: string;
            elements: ArrayLike<Control>;
          }
          const none = {
            found: false,
            sameForm: false,
            method: '',
            action: '',
            target: '',
            submitterOk: false,
          };
          const form = (el as unknown as Control).form ?? null;
          if (form === null) return none;
          const isSubmit = (c: Control): boolean => c.type === 'submit' || c.type === 'image';
          let effective: Control | null = null;
          let submitterOk = true;
          if (submit !== null) {
            const control = submit as unknown as Control;
            submitterOk = control.form === form && isSubmit(control);
            effective = control;
          } else {
            effective = Array.from(form.elements).find(isSubmit) ?? null;
          }
          const override = (name: string, value: string | undefined, fallback: string): string =>
            effective !== null && effective.hasAttribute(name) && value !== undefined
              ? value
              : fallback;
          return {
            found: true,
            sameForm: (user as unknown as Control | null)?.form === form,
            method: override('formmethod', effective?.formMethod, form.method).toLowerCase(),
            action: override('formaction', effective?.formAction, form.action),
            target: override('formtarget', effective?.formTarget, form.target),
            submitterOk,
          };
        },
        [username, submitter] as const,
      );
    } finally {
      await username.dispose();
      await submitter?.dispose();
    }
  };

  /**
   * Verifies the page and the form before anything is typed (exact login origin, the verified
   * form, POST, the full verified action, no other target, the effective submitter in the form),
   * then registers that action for one POST navigation of this page.
   */
  const prepareLoginForm = async (
    page: Page,
    login: VerifiedLogin,
    spec: LoginSpec,
    posts: ProbePostGate,
  ): Promise<boolean> => {
    if (!(await onOrigin(page, login.handle.origin))) return false;
    const form = await readLoginForm(page, spec);
    if (!form.found || !form.sameForm || !form.submitterOk) return false;
    if (form.method !== 'post' || (form.target !== '' && form.target !== '_self')) return false;
    if (!URL.canParse(form.action) || withoutHash(form.action) !== login.action) return false;
    scope.allowPost(login.action);
    posts.arm(page, login.action);
    return true;
  };

  interface Submitted {
    readonly response: Response | null;
    readonly redirect: StoppedRedirect | null;
    readonly durationMs: number;
  }

  /** Submits the verified, filled login form and waits for its response; never follows it. */
  const submitLogin = async (
    page: Page,
    policy: NetworkPolicy,
    probe: ProbeId,
    login: VerifiedLogin,
    spec: LoginSpec,
    posts: ProbePostGate,
  ): Promise<Submitted> => {
    requireBudget(probe);
    if (!(await onOrigin(page, login.handle.origin))) {
      throw new Error('The login page left its origin');
    }
    const mark = policy.blocked.length;
    const errorPage = watchErrorPage(page);
    const responded = page
      .waitForResponse(
        (r) =>
          r.request().isNavigationRequest() &&
          r.request().method() === 'POST' &&
          withoutHash(r.url()) === login.action,
      )
      .catch(() => null);
    const started = performance.now();
    try {
      if (spec.submit === undefined) {
        await resolveLocator(page, spec.password).first().press('Enter');
      } else {
        await resolveLocator(page, spec.submit).first().click();
      }
      const response = await Promise.race([
        responded,
        errorPage.committed.then(() => null),
        delay(PROBE_LIMITS.browserActionMs).then(() => null),
      ]);
      if (response !== null) {
        await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      }
      return {
        response,
        redirect: response === null ? stoppedRedirect(policy, mark, login.action) : null,
        durationMs: performance.now() - started,
      };
    } finally {
      posts.disarm();
      errorPage.dispose();
    }
  };

  /**
   * The login succeeded, decided without following anything: a stopped same-origin redirect that
   * is not the login page (and matches `successUrl` when set) and changed the cookie jar, or a
   * 2xx page that passes the success check (`successVisible`, else the password field is gone).
   */
  const loginSucceeded = async (
    page: Page,
    spec: LoginSpec,
    login: VerifiedLogin,
    submitted: Submitted,
    jarChanged: boolean,
  ): Promise<boolean> => {
    if (submitted.redirect !== null) {
      const { to } = submitted.redirect;
      if (!URL.canParse(to) || canonicalProbeOrigin(to) !== login.handle.origin) return false;
      const next = new URL(to);
      if (withoutHash(to) === withoutHash(login.pageUrl)) return false;
      if (
        spec.successUrl !== undefined &&
        !matchUrlPattern(spec.successUrl, `${next.pathname}${next.search}`)
      ) {
        return false;
      }
      return jarChanged;
    }
    const response = submitted.response;
    if (response === null || response.status() < 200 || response.status() >= 300) return false;
    if (!(await onOrigin(page, login.handle.origin))) return false;
    try {
      if (spec.successVisible !== undefined) {
        await resolveLocator(page, spec.successVisible).first().waitFor({ state: 'visible' });
      } else {
        await resolveLocator(page, spec.password).first().waitFor({ state: 'hidden' });
      }
      return true;
    } catch {
      return false;
    }
  };

  /** The redacted exchange of a browser response; the body is read only up to the cap. */
  const exchangeOf = async (
    context: BrowserContext,
    probe: ProbeId,
    method: ProbeMethod,
    url: string,
    response: Response | null,
    redirect: StoppedRedirect | null,
    durationMs: number,
    body?: string,
  ): Promise<ProbeExchange> => {
    const raw = response === null ? {} : await response.allHeaders();
    for (const value of setCookieValues(raw['set-cookie'])) redactor.add(value);
    await registerJar(context);
    const headers = withoutSecretHeaders(raw);
    let text = body ?? '';
    if (body === undefined && response !== null) {
      const declared = Number(headers['content-length']);
      if (!(Number.isFinite(declared) && declared > PROBE_LIMITS.maxResponseBytes)) {
        const bytes = await response.body().catch(() => Buffer.alloc(0));
        text = bytes.subarray(0, PROBE_LIMITS.maxResponseBytes).toString('utf8');
      }
    }
    return createProbeExchange(
      {
        probe,
        method,
        url,
        status: response?.status() ?? redirect?.status ?? null,
        headers: redirect === null ? headers : { ...headers, location: redirect.to },
        body: text,
        durationMs,
      },
      redactor,
    );
  };

  const loadCredentials = async (): Promise<TestCredentials | null> =>
    options.credentials === null ? null : options.credentials.load();

  // ---- operations

  const login = async (probe: ProbeId): Promise<ProbeLoginResult> => {
    if (loginSpec === null || verifiedLogin === null) return { ok: false, reason: 'no_login_page' };
    const credentials = await loadCredentials();
    if (credentials === null) return { ok: false, reason: 'no_credentials' };
    const origin = verifiedLogin.handle.origin;
    const posts = createProbePostGate();
    try {
      const cookies = await pool.withContext(
        async (context, policy) => {
          const page = await preparePage(context);
          const loaded = await goto(page, policy, probe, verifiedLogin.pageUrl);
          if (loaded.redirect !== null) throw new Error('The login page redirected');
          if (!(await prepareLoginForm(page, verifiedLogin, loginSpec, posts))) {
            throw new Error('The login form is not the verified login action');
          }
          await resolveLocator(page, loginSpec.username).first().fill(credentials.username);
          if (!(await onOrigin(page, origin))) throw new Error('The login page left its origin');
          await resolveLocator(page, loginSpec.password).first().fill(credentials.password);
          const before = new Map(
            (await context.cookies(origin)).map((c) => [cookieKey(c), c.value] as const),
          );
          const submitted = await submitLogin(page, policy, probe, verifiedLogin, loginSpec, posts);
          const after = await context.cookies(origin);
          const jarChanged = after.some((c) => before.get(cookieKey(c)) !== c.value);
          await registerJar(context);
          if (!(await loginSucceeded(page, loginSpec, verifiedLogin, submitted, jarChanged))) {
            throw new Error('The login did not succeed');
          }
          const secrets = [credentials.username, credentials.password].filter((s) => s !== '');
          return after
            .filter((c) => !secrets.some((s) => c.value.includes(s) || c.name.includes(s)))
            .map(snapshotCookie);
        },
        contextOptions(probe, origin, posts),
      );
      const session = sessions.issue(origin, cookies);
      const username = credentials.username.toLowerCase();
      return {
        ok: true,
        session,
        identity: {
          mentions: (text) => username !== '' && text.toLowerCase().includes(username),
        },
      };
    } catch (error) {
      if (isFatal(error) || budget.signal.aborted) throw error;
      return { ok: false, reason: 'login_failed' };
    }
  };

  const logout = async (
    probe: ProbeId,
    session: ProbeSession,
    action: ProbeLogoutAction,
  ): Promise<ProbeLogoutResult> => {
    const link = logoutLinks.get(action);
    if (link === undefined) {
      throw new ProbeRefusedError('unknown_action', 'The logout action was not issued by this run');
    }
    const cookies = sessions.cookies(session);
    if (action.origin !== session.origin) {
      throw new ProbeRefusedError('session_origin', 'The logout action is on another origin');
    }
    const origin = session.origin;
    const posts = createProbePostGate();
    return pool.withContext(
      async (context, policy): Promise<ProbeLogoutResult> => {
        const page = await preparePage(context);
        const loaded = await goto(page, policy, probe, link.pageUrl);
        if (loaded.redirect !== null || !(await onOrigin(page, origin))) {
          return { ok: false, reason: 'no_logout' };
        }
        const selector = link.via === 'link' ? 'a[href]' : 'form';
        const candidates = await page.locator(selector).evaluateAll((els) =>
          els.map((el) => {
            const node = el as { href?: unknown; action?: unknown; method?: unknown };
            const href = typeof node.href === 'string' ? node.href : node.action;
            return {
              href: typeof href === 'string' ? href : '',
              method: typeof node.method === 'string' ? node.method.toUpperCase() : 'GET',
            };
          }),
        );
        const index = candidates.findIndex(
          (c) =>
            c.href !== '' &&
            URL.canParse(c.href) &&
            canonicalProbeOrigin(c.href) === origin &&
            (c.href === link.url || redactor.redact(c.href) === link.url),
        );
        const found = candidates[index];
        if (found === undefined) return { ok: false, reason: 'no_logout' };
        const method: ProbeMethod = link.via === 'form' && found.method === 'POST' ? 'POST' : 'GET';
        const actionUrl = withoutHash(found.href);
        if (method === 'POST') {
          // The verified logout action is the only POST this page may send, once.
          scope.allowPost(actionUrl);
          posts.arm(page, actionUrl);
        }
        scope.assertTarget(actionUrl, method);
        requireBudget(probe);
        const before = await context.cookies(origin);
        const mark = policy.blocked.length;
        const errorPage = watchErrorPage(page);
        const responded = page
          .waitForResponse(
            (r) =>
              r.request().isNavigationRequest() &&
              r.request().method() === method &&
              withoutHash(r.url()) === actionUrl,
          )
          .catch(() => null);
        const started = performance.now();
        try {
          const element = page.locator(selector).nth(index);
          if (link.via === 'link') {
            await element.click();
          } else {
            await element.evaluate((form) => {
              (form as unknown as { requestSubmit(): void }).requestSubmit();
            });
          }
          const response = await Promise.race([
            responded,
            errorPage.committed.then(() => null),
            delay(PROBE_LIMITS.browserActionMs).then(() => null),
          ]);
          const redirect = response === null ? stoppedRedirect(policy, mark, actionUrl) : null;
          const status = response?.status() ?? redirect?.status ?? null;
          // Accepted: a response to this exact action, not an error, and the app ended the
          // session (its cookies changed) or sent the browser elsewhere on its own origin.
          const after = new Map(
            (await context.cookies(origin)).map((c) => [cookieKey(c), c.value] as const),
          );
          const cookiesChanged = before.some((c) => after.get(cookieKey(c)) !== c.value);
          const movedOn =
            redirect !== null &&
            URL.canParse(redirect.to) &&
            canonicalProbeOrigin(redirect.to) === origin &&
            withoutHash(redirect.to) !== actionUrl;
          if (status === null || status < 200 || status >= 400 || !(cookiesChanged || movedOn)) {
            return { ok: false, reason: 'no_logout' };
          }
          const exchange = await exchangeOf(
            context,
            probe,
            method,
            actionUrl,
            response,
            redirect,
            performance.now() - started,
          );
          return { ok: true, exchange };
        } finally {
          posts.disarm();
          errorPage.dispose();
        }
      },
      { ...contextOptions(probe, origin, posts), storageState: sessionStorageState(cookies) },
    );
  };

  let synthetic: Promise<{ held: HeldContext; page: Page; posts: ProbePostGate }> | null = null;

  const attemptSyntheticLogin = async (nonce: string): Promise<ProbeLoginAttempt> => {
    const probe: ProbeId = 'rate_limit';
    if (loginSpec === null || verifiedLogin === null) {
      throw new ProbeRefusedError('unknown_action', 'There is no verified login action');
    }
    if (!/^[0-9a-f]{1,32}$/.test(nonce)) throw new RangeError('The nonce is not lower-case hex');
    if (synthetic === null) {
      const posts = createProbePostGate();
      synthetic = holdContext(pool, contextOptions(probe, verifiedLogin.handle.origin, posts)).then(
        async (held) => ({ held, page: await preparePage(held.context), posts }),
      );
    }
    const { held, page, posts } = await synthetic;
    const password = resolveLocator(page, loginSpec.password).first();
    const onForm =
      (await onOrigin(page, verifiedLogin.handle.origin)) &&
      (await password.isVisible().catch(() => false));
    if (!onForm) {
      const loaded = await goto(page, held.policy, probe, verifiedLogin.pageUrl);
      if (loaded.redirect !== null) throw new Error('The login page redirected');
    }
    if (!(await prepareLoginForm(page, verifiedLogin, loginSpec, posts))) {
      throw new ProbeRefusedError('unknown_action', 'The login form is not the verified action');
    }
    const secret = randomBytes(12).toString('hex');
    // Registered before anything is typed: an error page that echoes it stays clean.
    redactor.add(secret);
    await resolveLocator(page, loginSpec.username)
      .first()
      .fill(`verdict-probe-${nonce}@example.invalid`);
    await password.fill(secret);
    const submitted = await submitLogin(page, held.policy, probe, verifiedLogin, loginSpec, posts);
    const raw = submitted.response === null ? {} : await submitted.response.allHeaders();
    const headers = withoutSecretHeaders(raw);
    const text =
      submitted.response === null
        ? ''
        : (
            await page
              .locator('body')
              .innerText()
              .catch(() => '')
          ).slice(0, ATTEMPT_TEXT_CHARS);
    const exchange = await exchangeOf(
      held.context,
      probe,
      'POST',
      verifiedLogin.action,
      submitted.response,
      submitted.redirect,
      submitted.durationMs,
      text,
    );
    return {
      status: submitted.response?.status() ?? submitted.redirect?.status ?? null,
      headers:
        submitted.redirect === null ? headers : { ...headers, location: submitted.redirect.to },
      text: () => text,
      durationMs: submitted.durationMs,
      exchange,
    };
  };

  const handle = (probe: ProbeId): ProbeBrowser => ({
    loginAction: () => verifiedLogin?.handle ?? null,
    logoutActions: () => logoutActions,
    login: () => login(probe),
    logout: (session, action) => logout(probe, session, action),
  });

  return {
    forProbe: handle,
    forRateLimit: () => ({
      ...handle('rate_limit'),
      attemptSyntheticLogin,
    }),
    async close(): Promise<void> {
      const held = synthetic;
      synthetic = null;
      if (held !== null) (await held.catch(() => null))?.held.release();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The factory

export interface ProbeClientDependencies extends ProbeNetworkOptions {
  /** The run's browser pool; null disables the browser probes. */
  readonly pool: BrowserPool | null;
  /**
   * Launch a dedicated probe browser (`probeIsolation`: resolver limited to the scope's pinned
   * names and `localhost`, no prediction or prefetch, Chromium's own connections to a dead proxy)
   * on first use instead of using `pool`, which then only says whether a browser may run.
   * Closed with the clients.
   */
  readonly dedicatedBrowser?: boolean;
  readonly engineVersion?: string;
  /** Resolves `localhost` in probe browser contexts (injectable for tests). */
  readonly resolveBrowserHost?: NetworkPolicyOptions['resolveHost'];
}

/**
 * A one-context pool over a probe browser launched on first use for `scope`'s pinned names,
 * aborted with `signal`.
 */
export function dedicatedProbePool(
  hostPins: Readonly<Record<string, string>>,
  signal: AbortSignal,
): BrowserPool {
  let launched: Promise<BrowserPool> | null = null;
  let closed = false;
  const launch = (): Promise<BrowserPool> => {
    launched ??= createBrowserPool({
      workers: 1,
      headless: true,
      signal,
      hostPins,
      probeIsolation: true,
    });
    return launched;
  };
  return {
    workers: 1,
    get closed(): boolean {
      return closed;
    },
    async withContext(fn, opts) {
      return (await launch()).withContext(fn, opts);
    },
    async close(): Promise<void> {
      closed = true;
      const pool = launched;
      if (pool !== null) await (await pool.catch(() => null))?.close();
    },
  };
}

/** The `ProbeClientFactory` of a run: the probe HTTP client and, with a pool, the probe browser. */
export function createProbeClientFactory(deps: ProbeClientDependencies): ProbeClientFactory {
  return ({ scope, budget, redactor, surface, loginSpec, credentials }): ProbeClients => {
    const probeRedactor = createProbeRedactor(redactor);
    const sessions = createProbeSessionVault(probeRedactor);
    const dispatcher = createProbeDispatcher();
    const http = createProbeHttp({
      scope,
      budget,
      redactor: probeRedactor,
      sessions,
      dispatcher,
      ...(deps.engineVersion === undefined ? {} : { engineVersion: deps.engineVersion }),
      ...(deps.resolveHost === undefined ? {} : { resolveHost: deps.resolveHost }),
      ...(deps.createConnector === undefined ? {} : { createConnector: deps.createConnector }),
    });
    const pool =
      deps.pool === null
        ? null
        : deps.dedicatedBrowser === true
          ? dedicatedProbePool(scope.hostPins, budget.signal)
          : deps.pool;
    const browser =
      pool === null
        ? null
        : createProbeBrowser({
            pool,
            scope,
            budget,
            redactor: probeRedactor,
            sessions,
            surface,
            loginSpec,
            credentials,
            dispatcher,
            ...(deps.engineVersion === undefined ? {} : { engineVersion: deps.engineVersion }),
            ...(deps.resolveBrowserHost === undefined
              ? {}
              : { resolveHost: deps.resolveBrowserHost }),
          });
    return {
      forProbe<P extends ProbeId>(probe: P): ProbeHandles<P> {
        const handles = {
          http: http.forProbe(probe),
          browser:
            browser === null
              ? null
              : probe === 'rate_limit'
                ? browser.forRateLimit()
                : browser.forProbe(probe),
        };
        return handles as ProbeHandles<P>;
      },
      async close(): Promise<void> {
        await browser?.close();
        if (pool !== null && pool !== deps.pool) await pool.close();
        await http.close();
      },
    };
  };
}
