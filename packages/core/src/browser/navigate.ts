import type { Frame, Page, Request, Response } from 'playwright';
import {
  gotoFollowingRedirects,
  withoutCredentials,
  type BlockedRequest,
  type NetworkPolicy,
} from '../network/index.js';

// Navigation for the crawler and the SpecRunner (SPEC §4.4). The network policy aborts a
// redirected navigation at its first hop; `gotoFollowingRedirects` navigates to each checked
// target afresh, so a page that redirects inside the OriginSet still loads with every hop
// checked. A redirect that leaves the OriginSet stays blocked and is named in the error.

/** A navigation whose redirect chain left the OriginSet. */
export class BlockedRedirectError extends Error {
  override readonly name = 'BlockedRedirectError';
  /** The refused redirect target as logged (without credentials, redacted, capped). */
  readonly target: string;

  constructor(from: string, target: string) {
    super(
      `${from} redirected to ${target}, which is outside the OriginSet; the redirect was blocked`,
    );
    this.target = target;
  }
}

export async function navigate(
  page: Page,
  policy: NetworkPolicy,
  url: string,
  options?: Parameters<Page['goto']>[1],
): Promise<Response | null> {
  const mark = policy.blocked.length;
  try {
    return await gotoFollowingRedirects(page, policy, url, options);
  } catch (error) {
    const refused = refusedRedirect(policy, policy.blocked.slice(mark), url);
    if (refused?.redirectTo !== undefined) {
      throw new BlockedRedirectError(refused.url, refused.redirectTo);
    }
    throw error;
  }
}

/**
 * Walks the document redirect chain that started at `url` to the hop the policy refused. The
 * chain is matched on the full URLs; the returned entry carries the logged (redacted) ones.
 */
function refusedRedirect(
  policy: NetworkPolicy,
  entries: readonly BlockedRequest[],
  url: string,
): BlockedRequest | undefined {
  let current = withoutCredentials(URL.canParse(url) ? new URL(url).href : url);
  for (const entry of entries) {
    const full = policy.fullUrls(entry);
    if (entry.resourceType !== 'document' || full?.url !== current) continue;
    if (entry.reason === 'redirect_not_allowed') return entry;
    if (entry.reason !== 'redirect_not_replayable' || full.redirectTo === undefined)
      return undefined;
    current = full.redirectTo;
  }
  return undefined;
}

/** How long a follow-up waits for Chromium to commit the error page of the aborted hop. */
const ERROR_PAGE_WAIT_MS = 2000;

/**
 * Follows the redirects of navigations a page starts itself (a link click, a form submission,
 * a key press). The policy aborts such a navigation at its first redirect and logs the checked
 * target; the follower then navigates the main frame to that target through {@link navigate},
 * so every further hop is checked again. A redirected POST continues as a GET, as browsers do
 * for 301, 302 and 303. Navigations the runner starts itself are followed by `navigate` and are
 * ignored here while {@link RedirectFollower.own} runs.
 */
export interface RedirectFollower {
  /** Runs a navigation of the runner's own; page-initiated redirects are not followed meanwhile. */
  own<T>(navigation: () => Promise<T>): Promise<T>;
  /** Resolves once no follow-up navigation is running, or after `timeoutMs`. */
  idle(timeoutMs: number): Promise<void>;
  /**
   * Why the last page-initiated main-frame navigation did not complete (a refused redirect,
   * a blocked origin, a failed follow-up), or `null`. Redacted by the policy's logger.
   */
  lastProblem(): string | null;
  dispose(): void;
}

export function followPageRedirects(
  page: Page,
  policy: NetworkPolicy,
  options: { readonly timeoutMs: number },
): RedirectFollower {
  let owned = 0;
  let pending: Promise<void> = Promise.resolve();
  let running = 0;
  let problem: string | null = null;

  const onFailed = (request: Request): void => {
    if (owned > 0 || !isMainFrameNavigation(page, request)) return;
    const requested = withoutCredentials(request.url());
    const entry = policy.blocked
      .toReversed()
      .find(
        (blocked) =>
          blocked.resourceType === 'document' && policy.fullUrls(blocked)?.url === requested,
      );
    if (entry === undefined) return;
    const target =
      entry.reason === 'redirect_not_replayable' ? policy.fullUrls(entry)?.redirectTo : undefined;
    if (target === undefined) {
      problem =
        entry.redirectTo === undefined
          ? `Navigation to ${entry.url} was blocked (${entry.reason})`
          : `${entry.url} redirected to ${entry.redirectTo}, which was blocked (${entry.reason})`;
      return;
    }
    problem = null;
    running += 1;
    pending = pending
      .then(async () => {
        await errorPageCommitted(page, ERROR_PAGE_WAIT_MS);
        owned += 1;
        try {
          await navigate(page, policy, target, { waitUntil: 'load', timeout: options.timeoutMs });
        } finally {
          owned -= 1;
        }
      })
      .catch((error: unknown) => {
        problem =
          error instanceof BlockedRedirectError
            ? error.message
            : `Following the redirect of ${entry.url} failed`;
      })
      .finally(() => {
        running -= 1;
      });
  };
  page.on('requestfailed', onFailed);

  return {
    async own<T>(navigation: () => Promise<T>): Promise<T> {
      problem = null;
      owned += 1;
      try {
        return await navigation();
      } finally {
        owned -= 1;
      }
    },
    async idle(timeoutMs: number): Promise<void> {
      if (running === 0) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
        }),
      ]);
      clearTimeout(timer);
    },
    lastProblem: () => problem,
    dispose(): void {
      page.off('requestfailed', onFailed);
    },
  };
}

function isMainFrameNavigation(page: Page, request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame() === page.mainFrame();
  } catch {
    return false;
  }
}

/** Resolves once the main frame shows Chromium's error page, or after `timeoutMs`. */
function errorPageCommitted(page: Page, timeoutMs: number): Promise<void> {
  if (page.url().startsWith('chrome-error:')) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      page.off('framenavigated', onNavigated);
      resolve();
    };
    const onNavigated = (frame: Frame): void => {
      if (frame === page.mainFrame() && frame.url().startsWith('chrome-error:')) done();
    };
    const timer = setTimeout(done, timeoutMs);
    page.on('framenavigated', onNavigated);
  });
}
