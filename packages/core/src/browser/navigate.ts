import type { Page, Response } from 'playwright';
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
