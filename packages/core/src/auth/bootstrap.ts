// AuthBootstrap (SPEC §3.3, §4.4; PHASES Phase 2): when test credentials exist, log in once with
// the login spec before the tests run and share the resulting Playwright storage state, so there is
// no login per test. The login runs in a policed context like every other test, and during it no
// document or frame outside the OriginSet is loaded at all, allowlisted ones included: such a
// document could read what is typed into it, and the app's non-HttpOnly cookies (cookies are not
// port-scoped). Credentials are typed only into a page whose committed origin is in the OriginSet,
// checked right before each fill and the submit. The captured state keeps only cookies and storage
// of OriginSet origins, never an entry that holds a submitted credential, and stays in memory when
// the credentials are session-only; the browser pool's network policy sends it only to OriginSet
// origins (allowlisted origins are fetched without credentials).
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  AppPathSchema,
  LocatorSchema,
  matchUrlPattern,
  UrlPatternSchema,
  type Locator,
  type TestSpec,
} from '@verdict/shared';
import type { Frame, Locator as PageLocator, Page } from 'playwright';
import { navigate } from '../browser/navigate.js';
import type { BrowserPool, StorageState } from '../browser/pool.js';
import type { NetworkPolicy } from '../network/network-policy.js';
import { destinationOrigin, type OriginSet } from '../network/origin-set.js';
import type { TestCredentials, TestCredentialSource } from './credentials.js';

/** How to log in to the app under test. */
export interface LoginSpec {
  /** Origin the login page is resolved against; must be in the OriginSet. */
  readonly baseUrl: string;
  /** Relative app path of the login page, e.g. `/login`. */
  readonly path: string;
  readonly username: Locator;
  readonly password: Locator;
  /** Clicked after filling the form; without one, Enter is pressed in the password field. */
  readonly submit?: Locator;
  /** URL pattern (SPEC §5.1) the page reaches after a successful login. */
  readonly successUrl?: string;
  /** An element that is visible only after a successful login. */
  readonly successVisible?: Locator;
}

/**
 * A login spec as a file gives it (CLI `--login-spec <path>`): the base URL is optional and
 * defaults to the run's entry origin.
 */
export const LoginSpecFileSchema = z
  .object({
    baseUrl: z.string().max(2048).optional(),
    path: AppPathSchema,
    username: LocatorSchema,
    password: LocatorSchema,
    submit: LocatorSchema.optional(),
    successUrl: UrlPatternSchema.optional(),
    successVisible: LocatorSchema.optional(),
  })
  .strict();
export type LoginSpecInput = z.infer<typeof LoginSpecFileSchema>;

/** The login spec of an input, resolved against the run's entry origin. */
export function resolveLoginSpec(input: LoginSpecInput, entryOrigin: string): LoginSpec {
  const { baseUrl, submit, successUrl, successVisible, ...rest } = input;
  return {
    ...rest,
    baseUrl: baseUrl ?? entryOrigin,
    ...(submit === undefined ? {} : { submit }),
    ...(successUrl === undefined ? {} : { successUrl }),
    ...(successVisible === undefined ? {} : { successVisible }),
  };
}

const PASSWORD_HINT = /pass(?:word|code|phrase)?|pwd/i;

function locatorText(locator: Locator): string {
  switch (locator.by) {
    case 'role':
      return locator.name ?? '';
    case 'label':
    case 'placeholder':
    case 'text':
      return locator.text;
    case 'testid':
      return locator.id;
  }
}

/**
 * The login spec a generated `auth` spec describes, or null: it opens a page, fills a password
 * field and one other field (the username), and may click a submit control and check where it
 * landed. Only the shape is taken from the spec; the values typed are the stored credentials.
 */
export function loginSpecFromTestSpec(spec: TestSpec, entryOrigin: string): LoginSpec | null {
  if (spec.category !== 'auth' || spec.requiresAuth) return null;
  const goto = spec.steps.find((step) => step.action === 'goto');
  if (goto?.action !== 'goto') return null;
  const fills = spec.steps.flatMap((step) => (step.action === 'fill' ? [step.target] : []));
  const password = fills.find((target) => PASSWORD_HINT.test(locatorText(target)));
  const username = fills.find((target) => target !== password);
  if (password === undefined || username === undefined) return null;
  const after = spec.steps.slice(spec.steps.findIndex((step) => step.action === 'fill'));
  const click = after.find((step) => step.action === 'click');
  const url = after.find((step) => step.action === 'wait_for_url' || step.action === 'expect_url');
  const visible = after.find((step) => step.action === 'expect_visible');
  return {
    baseUrl: entryOrigin,
    path: goto.path,
    username,
    password,
    ...(click?.action === 'click' ? { submit: click.target } : {}),
    ...(url?.action === 'wait_for_url' || url?.action === 'expect_url'
      ? { successUrl: url.pattern }
      : {}),
    ...(visible?.action === 'expect_visible' ? { successVisible: visible.target } : {}),
  };
}

export interface BootstrapAuthOptions {
  readonly loginSpec: LoginSpec;
  /** The run's OriginSet: the login runs, and the state is kept, only for these origins. */
  readonly originSet: OriginSet;
  readonly credentials: TestCredentialSource;
  /**
   * Where the storage state file is written (inside the run folder), file mode `0600`. Used only
   * when the credentials persist in the OS keyring; session-only credentials leave nothing on
   * disk, and without a path the state stays in memory as well.
   */
  readonly storageStatePath?: string;
  readonly signal: AbortSignal;
  /** The user's network allowlist (fetched without credentials). */
  readonly allowlist?: OriginSet;
  /** Whole login, navigation included. Default 30 s. */
  readonly timeoutMs?: number;
  /** Per action. Default 5 s. */
  readonly actionTimeoutMs?: number;
  /** Applied to failure messages (the credentials are masked in any case). */
  readonly redact?: (text: string) => string;
}

export type AuthBootstrapResult =
  | { readonly status: 'skipped'; readonly reason: 'no_credentials' }
  | {
      readonly status: 'ok';
      /**
       * Pass this to `runSpec` as `storageState`: the file path when it was written, otherwise
       * the state itself (held in memory only).
       */
      readonly storageState: string | StorageState;
      /** The origins whose storage the state carries (all in the OriginSet). */
      readonly origins: readonly string[];
      readonly cookies: number;
    }
  | { readonly status: 'failed'; readonly message: string };

export type { StorageState };

/** A Playwright locator for a DSL locator. */
export function resolveLocator(page: Page, locator: Locator): PageLocator {
  switch (locator.by) {
    case 'role':
      return page.getByRole(locator.role, locator.name === undefined ? {} : { name: locator.name });
    case 'label':
      return page.getByLabel(locator.text);
    case 'placeholder':
      return page.getByPlaceholder(locator.text);
    case 'text':
      return page.getByText(locator.text);
    case 'testid':
      return page.getByTestId(locator.id);
  }
}

/** Whether a cookie for `domain` would be sent to `hostname` (RFC 6265 domain match). */
function domainMatches(domain: string, hostname: string): boolean {
  const cookieDomain = domain.replace(/^\./, '').toLowerCase();
  const host = hostname.toLowerCase();
  return host === cookieDomain || host.endsWith(`.${cookieDomain}`);
}

/**
 * The storage state reduced to OriginSet origins: cookies whose domain matches an OriginSet host,
 * and local storage of OriginSet origins only.
 */
export function filterStorageState(state: StorageState, originSet: OriginSet): StorageState {
  const hosts = originSet.list().map((origin) => new URL(origin).hostname);
  return {
    ...state,
    cookies: state.cookies.filter((cookie) =>
      hosts.some((host) => domainMatches(cookie.domain, host)),
    ),
    origins: state.origins.filter((entry) => originSet.has(entry.origin)),
  };
}

/** The forms a submitted value may be stored in (as typed, URL-encoded, form-encoded). */
function credentialForms(credentials: TestCredentials): string[] {
  const forms = new Set<string>();
  for (const value of [credentials.username, credentials.password]) {
    if (value.length === 0) continue;
    forms.add(value);
    forms.add(encodeURIComponent(value));
    forms.add(new URLSearchParams({ v: value }).toString().slice(2));
  }
  return [...forms];
}

/**
 * The state without any cookie or local-storage entry that holds a submitted credential: an app
 * that remembers the typed email or password must not make Verdict keep it.
 */
export function withoutCredentialValues(
  state: StorageState,
  credentials: TestCredentials,
): StorageState {
  const forms = credentialForms(credentials);
  const holds = (text: string): boolean => forms.some((form) => text.includes(form));
  return {
    ...state,
    cookies: state.cookies.filter((cookie) => !holds(cookie.name) && !holds(cookie.value)),
    origins: state.origins.map((entry) => ({
      ...entry,
      localStorage: entry.localStorage.filter((item) => !holds(item.name) && !holds(item.value)),
    })),
  };
}

/** Throws unless the page's committed document is on an OriginSet origin. */
async function assertOnOriginSet(page: Page, originSet: OriginSet): Promise<void> {
  const committed = page.url();
  // The document's own idea of its origin, which a pending navigation cannot change under us.
  const origin: unknown = await page.evaluate('location.origin').catch(() => null);
  if (!originSet.has(committed) || typeof origin !== 'string' || !originSet.has(origin)) {
    throw new Error('The login page left the OriginSet; credentials were not entered');
  }
}

function maskCredentials(text: string, credentials: TestCredentials): string {
  let masked = text;
  for (const secret of [credentials.password, credentials.username]) {
    if (secret.length > 0) masked = masked.replaceAll(secret, '[REDACTED]');
  }
  return masked;
}

async function waitForLogin(page: Page, spec: LoginSpec, originSet: OriginSet): Promise<void> {
  const checks: Promise<unknown>[] = [];
  const { successUrl, successVisible } = spec;
  if (successUrl !== undefined) {
    checks.push(
      page.waitForURL((url) => {
        return originSet.has(url) && matchUrlPattern(successUrl, `${url.pathname}${url.search}`);
      }),
    );
  }
  if (successVisible !== undefined) {
    checks.push(resolveLocator(page, successVisible).first().waitFor({ state: 'visible' }));
  }
  if (checks.length === 0) {
    // No explicit check: a successful login takes the password field away.
    checks.push(resolveLocator(page, spec.password).first().waitFor({ state: 'hidden' }));
  }
  // Every check is observed, so a second failure is never an unhandled rejection.
  for (const check of checks) check.catch(() => undefined);
  await Promise.all(checks);
}

/**
 * The target of a redirected form post the network policy stopped (it does not replay a POST
 * redirect; SPEC §4.4), when that target is an OriginSet origin.
 */
function stoppedPostRedirect(
  policy: NetworkPolicy,
  mark: number,
  originSet: OriginSet,
): string | null {
  for (const entry of policy.blocked.slice(mark)) {
    if (entry.resourceType !== 'document' || entry.reason !== 'redirect_not_replayable') continue;
    const target = policy.fullUrls(entry)?.redirectTo;
    if (target !== undefined && originSet.has(target)) return target;
  }
  return null;
}

/** Resolves once the page's main frame commits Chromium's error page. */
interface ErrorPageWatch {
  readonly committed: Promise<void>;
  dispose(): void;
}

/**
 * Watches for the error page Chromium commits for a navigation the network policy blocked. Start
 * it before the navigation, so a commit that arrives before anyone waits for it is not missed.
 */
function watchErrorPage(page: Page): ErrorPageWatch {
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
  return {
    committed,
    dispose: () => {
      dispose();
    },
  };
}

/**
 * Waits until the login succeeded. A login form that answers its POST with a redirect (the usual
 * 303 to the app) is stopped at that hop by the network policy with its cookies kept; the target
 * is then loaded with a plain navigation, which the policy checks like any other. That navigation
 * starts only once Chromium has committed the error page of the stopped POST: the policy logs the
 * stop before the browser has even received the abort, and a navigation started in between is
 * interrupted by the error page.
 */
async function settleLogin(
  page: Page,
  policy: NetworkPolicy,
  spec: LoginSpec,
  originSet: OriginSet,
  mark: number,
  errorPage: ErrorPageWatch,
): Promise<void> {
  const success = waitForLogin(page, spec, originSet);
  success.catch(() => undefined);
  await Promise.race([success, errorPage.committed]);
  const target = stoppedPostRedirect(policy, mark, originSet);
  if (target === null) {
    await success;
    return;
  }
  await navigate(page, policy, target);
  await waitForLogin(page, spec, originSet);
}

/**
 * Logs in with the stored credentials and writes the storage state for the run. Returns
 * `skipped` when no credentials exist; a failed login is reported, never thrown, so the run
 * continues without authentication.
 */
export async function bootstrapAuth(
  pool: BrowserPool,
  options: BootstrapAuthOptions,
): Promise<AuthBootstrapResult> {
  const { loginSpec: spec, originSet } = options;
  const credentials = await options.credentials.load();
  if (credentials === null) return { status: 'skipped', reason: 'no_credentials' };

  const fail = (error: unknown): AuthBootstrapResult => {
    const text = error instanceof Error ? error.message : String(error);
    const masked = maskCredentials(text, credentials);
    return {
      status: 'failed',
      message: options.redact === undefined ? masked : options.redact(masked),
    };
  };

  const entry = destinationOrigin(spec.baseUrl);
  if (entry === null || !originSet.has(spec.baseUrl)) {
    return fail(new Error('The login page is not on an OriginSet origin'));
  }
  const resolved = originSet.resolveAppPath(spec.path, entry);
  if (!resolved.ok) return fail(new Error(`The login path was refused: ${resolved.message}`));

  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  const signal = AbortSignal.any([options.signal, timeout]);
  const actionTimeoutMs = options.actionTimeoutMs ?? 5_000;
  try {
    const state = await pool.withContext(
      async (context, policy) => {
        // Registered after the policy's handler, so it runs first: no document or frame outside
        // the OriginSet is loaded during the login, allowlisted or not.
        await context.route(
          () => true,
          async (route, request) => {
            if (request.isNavigationRequest() && !originSet.has(request.url())) {
              await route.abort('blockedbyclient');
              return;
            }
            await route.fallback();
          },
        );
        const page = await context.newPage();
        page.setDefaultTimeout(actionTimeoutMs);
        page.setDefaultNavigationTimeout(actionTimeoutMs * 2);
        await navigate(page, policy, resolved.url.href);
        await assertOnOriginSet(page, originSet);
        await resolveLocator(page, spec.username).first().fill(credentials.username);
        const password = resolveLocator(page, spec.password).first();
        await assertOnOriginSet(page, originSet);
        await password.fill(credentials.password);
        const mark = policy.blocked.length;
        await assertOnOriginSet(page, originSet);
        const errorPage = watchErrorPage(page);
        try {
          if (spec.submit === undefined) await password.press('Enter');
          else await resolveLocator(page, spec.submit).first().click();
          await settleLogin(page, policy, spec, originSet, mark, errorPage);
        } finally {
          errorPage.dispose();
        }
        return withoutCredentialValues(
          filterStorageState(await context.storageState(), originSet),
          credentials,
        );
      },
      {
        originSet,
        signal,
        ...(options.allowlist === undefined ? {} : { allowlist: options.allowlist }),
        ...(options.redact === undefined ? {} : { redact: options.redact }),
      },
    );
    const path = options.storageStatePath;
    // Session-only credentials (no keyring) leave nothing derived from them on disk (SPEC §10).
    const persistent = options.credentials.persistence === 'keyring' && path !== undefined;
    if (persistent) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(state), { mode: 0o600 });
    }
    return {
      status: 'ok',
      storageState: persistent ? path : state,
      origins: state.origins.map((item) => item.origin),
      cookies: state.cookies.length,
    };
  } catch (error) {
    if (timeout.aborted && !options.signal.aborted) {
      return fail(new Error('The login did not complete in time'));
    }
    return fail(error);
  }
}
