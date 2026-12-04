// AuthBootstrap (SPEC §3.3, §4.4; PHASES Phase 2): when test credentials exist, log in once with
// the login spec before the tests run and share the resulting Playwright storage state, so there is
// no login per test. The login runs in a policed context like every other test. The captured state
// keeps only cookies and storage of OriginSet origins, and the browser pool's network policy sends
// it only to OriginSet origins (allowlisted origins are fetched without credentials).
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { matchUrlPattern, type Locator } from '@verdict/shared';
import type { BrowserContext, Locator as PageLocator, Page } from 'playwright';
import { navigate } from '../browser/navigate.js';
import type { BrowserPool } from '../browser/pool.js';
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

export interface BootstrapAuthOptions {
  readonly loginSpec: LoginSpec;
  /** The run's OriginSet: the login runs, and the state is kept, only for these origins. */
  readonly originSet: OriginSet;
  readonly credentials: TestCredentialSource;
  /** Where the storage state file is written (inside the run folder). */
  readonly storageStatePath: string;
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
      /** Pass this to `BrowserPool.withContext` / `runSpec` as `storageState`. */
      readonly storageState: string;
      /** The origins whose storage the state carries (all in the OriginSet). */
      readonly origins: readonly string[];
      readonly cookies: number;
    }
  | { readonly status: 'failed'; readonly message: string };

export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

/** A Playwright locator for a DSL locator. */
export function resolveLocator(page: Page, locator: Locator): PageLocator {
  switch (locator.by) {
    case 'role':
      return page.getByRole(
        locator.role,
        locator.name === undefined ? {} : { name: locator.name },
      );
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

/**
 * Waits until the login succeeded. A login form that answers its POST with a redirect (the usual
 * 303 to the app) is stopped at that hop by the network policy with its cookies kept; the target
 * is then loaded with a plain navigation, which the policy checks like any other.
 */
async function settleLogin(
  page: Page,
  policy: NetworkPolicy,
  spec: LoginSpec,
  originSet: OriginSet,
  mark: number,
  signal: AbortSignal,
): Promise<void> {
  const success = waitForLogin(page, spec, originSet);
  success.catch(() => undefined);
  const redirected = new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (signal.aborted || stoppedPostRedirect(policy, mark, originSet) !== null) {
        clearInterval(timer);
        resolve();
      }
    }, 50);
    const settle = (): void => {
      clearInterval(timer);
      resolve();
    };
    success.then(settle, settle);
  });
  await Promise.race([success, redirected]);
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
    return { status: 'failed', message: options.redact === undefined ? masked : options.redact(masked) };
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
        const page = await context.newPage();
        page.setDefaultTimeout(actionTimeoutMs);
        page.setDefaultNavigationTimeout(actionTimeoutMs * 2);
        await navigate(page, policy, resolved.url.href);
        await resolveLocator(page, spec.username).first().fill(credentials.username);
        const password = resolveLocator(page, spec.password).first();
        await password.fill(credentials.password);
        const mark = policy.blocked.length;
        if (spec.submit === undefined) await password.press('Enter');
        else await resolveLocator(page, spec.submit).first().click();
        await settleLogin(page, policy, spec, originSet, mark, signal);
        return filterStorageState(await context.storageState(), originSet);
      },
      {
        originSet,
        signal,
        ...(options.allowlist === undefined ? {} : { allowlist: options.allowlist }),
        ...(options.redact === undefined ? {} : { redact: options.redact }),
      },
    );
    await mkdir(dirname(options.storageStatePath), { recursive: true });
    await writeFile(options.storageStatePath, JSON.stringify(state), { mode: 0o600 });
    return {
      status: 'ok',
      storageState: options.storageStatePath,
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
