// The probe browser (SPEC §9.7): policed contexts limited to the scope's origins, loopback only,
// with a request guard that aborts every method but GET and HEAD except a POST to a login or
// logout form action this module verified and registered itself. Every navigation and submit runs
// the scope check and the budget debit first and carries the probe headers. Credentials are typed
// only into a page whose committed origin is in scope; checks get opaque, origin-bound session
// and action handles and an identity predicate, never a credential or a cookie. Each handle is
// bound to the probe it is charged to; only the rate-limit probe can send synthetic logins.

import { randomBytes, randomUUID } from 'node:crypto';
import { canonicalProbeOrigin, type ProbeId } from '@verdict/shared';
import type { BrowserContext, Frame, Page, Response } from 'playwright';
import { resolveLocator, type LoginSpec } from '../auth/bootstrap.js';
import type { TestCredentials, TestCredentialSource } from '../auth/credentials.js';
import type { BrowserPool, WithContextOptions } from '../browser/pool.js';
import type { NetworkPolicy, NetworkRequestGuard } from '../network/network-policy.js';
import { OriginSet } from '../network/origin-set.js';
import { structuralUrl } from '../security/structural-key.js';
import type { Redactor } from '../security/redactor.js';
import {
  createProbeHttp,
  createProbeSessionVault,
  probeHeaders,
  withoutSecretHeaders,
  type ProbeNetworkOptions,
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

/** Most redirect hops a probe navigation follows (each one checked and charged). */
const MAX_NAVIGATION_HOPS = 5;
/** Characters of visible page text an attempt keeps. */
const ATTEMPT_TEXT_CHARS = 8_192;

/**
 * The request guard of probe contexts (third layer): GET and HEAD pass, a POST passes only to a
 * registered form action of the scope, everything else is aborted.
 */
export function probeRequestGuard(scope: ProbeScope): NetworkRequestGuard {
  return ({ method, url }) => {
    const upper = method.toUpperCase();
    if (upper === 'GET' || upper === 'HEAD') return true;
    if (upper !== 'POST') return false;
    try {
      scope.assertTarget(url, 'POST');
      return true;
    } catch {
      return false;
    }
  };
}

/** The policed context options of a probe context. */
export function probeContextOptions(input: {
  readonly scope: ProbeScope;
  readonly probe: ProbeId;
  readonly signal: AbortSignal;
  readonly redactor: Redactor;
  readonly engineVersion?: string;
  /** Replaces the request guard (tests of a single layer). */
  readonly requestGuard?: NetworkRequestGuard;
}): WithContextOptions {
  const { 'user-agent': userAgent, ...extra } = probeHeaders(input.probe, input.engineVersion);
  return {
    originSet: new OriginSet(input.scope.origins),
    signal: input.signal,
    loopbackOnly: true,
    requestGuard: input.requestGuard ?? probeRequestGuard(input.scope),
    extraHTTPHeaders: extra,
    ...(userAgent === undefined ? {} : { userAgent }),
    redact: (text) => input.redactor.redact(text),
  };
}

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

/** The checked target of the document redirect the policy stopped (for `url`, or any). */
function stoppedRedirect(policy: NetworkPolicy, mark: number, url?: string): string | null {
  for (const entry of policy.blocked.slice(mark)) {
    if (entry.resourceType !== 'document' || entry.reason !== 'redirect_not_replayable') continue;
    const full = policy.fullUrls(entry);
    if (full?.redirectTo !== undefined && (url === undefined || full.url === url)) {
      return full.redirectTo;
    }
  }
  return null;
}

/** `origin + pathname`, the key a verified action is compared on. */
function actionKey(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  const origin = canonicalProbeOrigin(parsed.href);
  return origin === null ? null : `${origin}${parsed.pathname}`;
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

export interface ProbeBrowserOptions {
  readonly pool: BrowserPool;
  readonly scope: ProbeScopeController;
  readonly budget: ProbeBudget;
  readonly redactor: Redactor;
  readonly sessions: ProbeSessionVault;
  readonly surface: ProbeSurface;
  readonly loginSpec: LoginSpec | null;
  readonly credentials: TestCredentialSource | null;
  readonly engineVersion?: string;
  /** Replaces the request guard (tests of a single layer). */
  readonly requestGuard?: NetworkRequestGuard;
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
  /** `origin + pathname` of the form action the surface captured; null when none was captured. */
  readonly actionKey: string | null;
}

/** Creates the probe browser over the run's browser pool. */
export function createProbeBrowser(options: ProbeBrowserOptions): ProbeBrowserPool {
  const { pool, scope, budget, redactor, sessions, loginSpec, surface } = options;
  const contextOptions = (probe: ProbeId): WithContextOptions =>
    probeContextOptions({
      scope,
      probe,
      signal: budget.signal,
      redactor,
      ...(options.engineVersion === undefined ? {} : { engineVersion: options.engineVersion }),
      ...(options.requestGuard === undefined ? {} : { requestGuard: options.requestGuard }),
    });
  const target = (url: string): RedactedText =>
    redactProbeText(structuralUrl(url, redactor) ?? url, redactor, PROBE_LIMITS.exchangeUrlChars);

  // ---- verified actions (from the login spec and the surface, never from a check)

  const verifiedLogin = ((): VerifiedLogin | null => {
    if (loginSpec === null || !URL.canParse(loginSpec.path, loginSpec.baseUrl)) return null;
    const pageUrl = new URL(loginSpec.path, loginSpec.baseUrl).href;
    const origin = canonicalProbeOrigin(pageUrl);
    if (origin === null || !scope.has(pageUrl)) return null;
    const pageKey = actionKey(pageUrl);
    const form = surface.forms.find(
      (f) =>
        f.hasPassword &&
        f.method === 'POST' &&
        actionKey(f.pageUrl) === pageKey &&
        canonicalProbeOrigin(f.action) === origin,
    );
    const key = form === undefined ? null : actionKey(form.action);
    const handle = Object.freeze({
      id: randomUUID(),
      origin,
      target: target(form?.action ?? pageUrl),
    }) as ProbeLoginAction;
    return { handle, pageUrl, actionKey: key };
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

  /**
   * Navigates with every redirect hop checked by the scope and charged to the budget: the policy
   * stops a redirected navigation at its first hop, and the target is then loaded afresh.
   */
  const goto = async (
    page: Page,
    policy: NetworkPolicy,
    probe: ProbeId,
    start: string,
  ): Promise<Response | null> => {
    let url = start;
    for (let hop = 0; ; hop += 1) {
      const checked = scope.assertTarget(url, 'GET');
      budget.debit(probe, 'navigation');
      const mark = policy.blocked.length;
      const errorPage = watchErrorPage(page);
      try {
        return await page.goto(checked.href);
      } catch (error) {
        const next = stoppedRedirect(policy, mark, checked.href);
        if (next === null || hop + 1 >= MAX_NAVIGATION_HOPS) throw error;
        await Promise.race([errorPage.committed, delay(PROBE_LIMITS.browserActionMs)]);
        url = next;
      } finally {
        errorPage.dispose();
      }
    }
  };

  const assertInScope = async (page: Page): Promise<void> => {
    const origin: unknown = await page.evaluate('location.origin').catch(() => null);
    if (!scope.has(page.url()) || typeof origin !== 'string' || !scope.has(origin)) {
      throw new Error('The page left the probe scope');
    }
  };

  /**
   * Registers the action of the login form on the page as the POST target, when it is the
   * verified login action (or, without a captured form, an action on the login page's origin).
   */
  const registerLoginAction = async (page: Page, login: VerifiedLogin): Promise<boolean> => {
    if (loginSpec === null) return false;
    const action: unknown = await resolveLocator(page, loginSpec.password)
      .first()
      .evaluate((el) => {
        const form = (el as { form?: { action?: unknown } | null }).form;
        return form === null || form === undefined ? null : form.action;
      });
    if (typeof action !== 'string' || !scope.has(action)) return false;
    if (canonicalProbeOrigin(action) !== login.handle.origin) return false;
    if (login.actionKey !== null && actionKey(action) !== login.actionKey) return false;
    scope.allowPost(action);
    return true;
  };

  /** Submits the filled login form and waits until the submit settled. */
  const submitLogin = async (
    page: Page,
    policy: NetworkPolicy,
    probe: ProbeId,
    spec: LoginSpec,
  ): Promise<{ response: Response | null; redirectTo: string | null; durationMs: number }> => {
    await assertInScope(page);
    budget.debit(probe, 'submit');
    const mark = policy.blocked.length;
    const errorPage = watchErrorPage(page);
    const responded = page
      .waitForResponse((r) => r.request().isNavigationRequest() && r.request().method() === 'POST')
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
        redirectTo: stoppedRedirect(policy, mark),
        durationMs: performance.now() - started,
      };
    } finally {
      errorPage.dispose();
    }
  };

  const waitForLogin = async (page: Page, spec: LoginSpec): Promise<void> => {
    if (spec.successVisible !== undefined) {
      await resolveLocator(page, spec.successVisible).first().waitFor({ state: 'visible' });
      return;
    }
    // Without an explicit check a successful login takes the password field away.
    await resolveLocator(page, spec.password).first().waitFor({ state: 'hidden' });
  };

  const exchangeOf = async (
    probe: ProbeId,
    method: ProbeMethod,
    url: string,
    response: Response | null,
    redirectTo: string | null,
    durationMs: number,
    body?: string,
  ): Promise<ProbeExchange> => {
    const headers = response === null ? {} : withoutSecretHeaders(await response.allHeaders());
    const text = body ?? (response === null ? '' : await response.text().catch(() => ''));
    return createProbeExchange(
      {
        probe,
        method,
        url,
        status: response?.status() ?? null,
        headers: redirectTo === null ? headers : { ...headers, location: redirectTo },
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
    try {
      const cookies = await pool.withContext(async (context, policy) => {
        const page = await preparePage(context);
        await goto(page, policy, probe, verifiedLogin.pageUrl);
        await assertInScope(page);
        if (!(await registerLoginAction(page, verifiedLogin))) {
          throw new Error('The login form is not the verified login action');
        }
        await resolveLocator(page, loginSpec.username).first().fill(credentials.username);
        await assertInScope(page);
        await resolveLocator(page, loginSpec.password).first().fill(credentials.password);
        const submitted = await submitLogin(page, policy, probe, loginSpec);
        if (submitted.redirectTo !== null) await goto(page, policy, probe, submitted.redirectTo);
        await waitForLogin(page, loginSpec);
        const secrets = [credentials.username, credentials.password].filter((s) => s !== '');
        return (await context.cookies(origin))
          .filter((c) => !secrets.some((s) => c.value.includes(s) || c.name.includes(s)))
          .map((c) => ({ name: c.name, value: c.value, path: c.path }));
      }, contextOptions(probe));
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
    const host = new URL(session.origin).hostname;
    const storageState = {
      cookies: cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: host,
        path: c.path === '' ? '/' : c.path,
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: 'Lax' as const,
      })),
      origins: [],
    };
    return pool.withContext(
      async (context, policy): Promise<ProbeLogoutResult> => {
        const page = await preparePage(context);
        await goto(page, policy, probe, link.pageUrl);
        await assertInScope(page);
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
            canonicalProbeOrigin(c.href) === session.origin &&
            (c.href === link.url || redactor.redact(c.href) === link.url),
        );
        const found = candidates[index];
        if (found === undefined) return { ok: false, reason: 'no_logout' };
        const method: ProbeMethod = link.via === 'form' && found.method === 'POST' ? 'POST' : 'GET';
        // The verified logout action is the only POST target this submit may reach.
        if (method === 'POST') scope.allowPost(found.href);
        const actionUrl = scope.assertTarget(found.href, method);
        budget.debit(probe, link.via === 'form' ? 'submit' : 'navigation');
        const mark = policy.blocked.length;
        const errorPage = watchErrorPage(page);
        const responded = page
          .waitForResponse(
            (r) => r.request().isNavigationRequest() && r.request().method() === method,
          )
          .catch(() => null);
        const started = performance.now();
        try {
          const element = page.locator(selector).nth(index);
          if (link.via === 'link') {
            await element.click();
          } else {
            await element.evaluate((form) => {
              (form as { requestSubmit(): void }).requestSubmit();
            });
          }
          const response = await Promise.race([
            responded,
            errorPage.committed.then(() => null),
            delay(PROBE_LIMITS.browserActionMs).then(() => null),
          ]);
          const exchange = await exchangeOf(
            probe,
            method,
            actionUrl.href,
            response,
            stoppedRedirect(policy, mark),
            performance.now() - started,
          );
          return { ok: true, exchange };
        } finally {
          errorPage.dispose();
        }
      },
      { ...contextOptions(probe), storageState },
    );
  };

  let synthetic: Promise<{ held: HeldContext; page: Page }> | null = null;

  const attemptSyntheticLogin = async (nonce: string): Promise<ProbeLoginAttempt> => {
    const probe: ProbeId = 'rate_limit';
    if (loginSpec === null || verifiedLogin === null) {
      throw new ProbeRefusedError('unknown_action', 'There is no verified login action');
    }
    if (!/^[0-9a-f]{1,32}$/.test(nonce)) throw new RangeError('The nonce is not lower-case hex');
    synthetic ??= holdContext(pool, contextOptions(probe)).then(async (held) => ({
      held,
      page: await preparePage(held.context),
    }));
    const { held, page } = await synthetic;
    const password = resolveLocator(page, loginSpec.password).first();
    const onForm = scope.has(page.url()) && (await password.isVisible().catch(() => false));
    if (!onForm) await goto(page, held.policy, probe, verifiedLogin.pageUrl);
    await assertInScope(page);
    if (!(await registerLoginAction(page, verifiedLogin))) {
      throw new ProbeRefusedError('unknown_action', 'The login form is not the verified action');
    }
    await resolveLocator(page, loginSpec.username)
      .first()
      .fill(`verdict-probe-${nonce}@example.invalid`);
    await password.fill(randomBytes(12).toString('hex'));
    const submitted = await submitLogin(page, held.policy, probe, loginSpec);
    const headers =
      submitted.response === null
        ? {}
        : withoutSecretHeaders(await submitted.response.allHeaders());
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
      probe,
      'POST',
      submitted.response?.url() ?? verifiedLogin.pageUrl,
      submitted.response,
      submitted.redirectTo,
      submitted.durationMs,
      text,
    );
    return {
      status: submitted.response?.status() ?? null,
      headers:
        submitted.redirectTo === null ? headers : { ...headers, location: submitted.redirectTo },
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

export interface ProbeClientDependencies extends ProbeNetworkOptions {
  /** The run's browser pool; null disables the browser probes. */
  readonly pool: BrowserPool | null;
  readonly engineVersion?: string;
}

/** The `ProbeClientFactory` of a run: the probe HTTP client and, with a pool, the probe browser. */
export function createProbeClientFactory(deps: ProbeClientDependencies): ProbeClientFactory {
  return ({ scope, budget, redactor, surface, loginSpec, credentials }): ProbeClients => {
    const sessions = createProbeSessionVault();
    const http = createProbeHttp({
      scope,
      budget,
      redactor,
      sessions,
      ...(deps.engineVersion === undefined ? {} : { engineVersion: deps.engineVersion }),
      ...(deps.resolveHost === undefined ? {} : { resolveHost: deps.resolveHost }),
      ...(deps.createConnector === undefined ? {} : { createConnector: deps.createConnector }),
    });
    const browser =
      deps.pool === null
        ? null
        : createProbeBrowser({
            pool: deps.pool,
            scope,
            budget,
            redactor,
            sessions,
            surface,
            loginSpec,
            credentials,
            ...(deps.engineVersion === undefined ? {} : { engineVersion: deps.engineVersion }),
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
        await http.close();
      },
    };
  };
}
