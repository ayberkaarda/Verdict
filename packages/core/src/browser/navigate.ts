import type { Page, Response } from 'playwright';
import {
  gotoFollowingRedirects,
  urlForLog,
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
  /** The refused redirect target (without credentials). */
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
    const refused = refusedRedirect(policy.blocked.slice(mark), url);
    if (refused?.redirectTo !== undefined) {
      throw new BlockedRedirectError(refused.url, refused.redirectTo);
    }
    throw error;
  }
}

/** Walks the document redirect chain that started at `url` to the hop the policy refused. */
function refusedRedirect(
  entries: readonly BlockedRequest[],
  url: string,
): BlockedRequest | undefined {
  let current = urlForLog(URL.canParse(url) ? new URL(url).href : url);
  for (const entry of entries) {
    if (entry.resourceType !== 'document' || entry.url !== current) continue;
    if (entry.reason === 'redirect_not_allowed') return entry;
    if (entry.reason !== 'redirect_not_replayable' || entry.redirectTo === undefined)
      return undefined;
    current = entry.redirectTo;
  }
  return undefined;
}
