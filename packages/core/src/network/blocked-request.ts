// Entries of the `blocked_requests` log (SPEC §4.4). Blocked CDN or font requests do not fail a
// test; blocked `document`, `xhr`, `fetch` and WebSocket requests become warnings.

export type BlockedReason =
  /** The request's origin is neither in the OriginSet nor in the user's network allowlist. */
  | 'origin_not_allowed'
  /** A 3xx response pointed at an origin that is not allowed; blocked at the redirect hop. */
  | 'redirect_not_allowed'
  /**
   * An allowed redirect that cannot be handed to the browser without an unchecked hop or a
   * response served under the wrong origin: any redirected navigation (`redirectTo` holds the
   * checked target, see `gotoFollowingRedirects`), or a CORS-mode subresource that was
   * redirected to another origin.
   */
  | 'redirect_not_replayable'
  /**
   * A request to an allowlisted origin outside the OriginSet that is not a bodyless `GET` or
   * `HEAD`; those origins only serve assets.
   */
  | 'external_method_not_allowed'
  /** A cross-origin fetch or XHR to the OriginSet from a document outside the OriginSet. */
  | 'cross_origin_not_allowed'
  /** The URL's scheme is not http(s). */
  | 'scheme_not_allowed'
  /** A WebSocket to an origin outside the OriginSet. */
  | 'websocket_not_allowed'
  /** A service-worker script fetch; service workers bypass `context.route()`. */
  | 'service_worker_not_allowed';

export type BlockedSeverity = 'warning' | 'info';

export interface BlockedRequest {
  /** Epoch milliseconds. */
  readonly t: number;
  /** The blocked URL (without credentials), capped at 2 048 characters. */
  readonly url: string;
  /** Normalised origin of `url`, or `null` if it has none. */
  readonly origin: string | null;
  readonly method: string;
  /** Playwright resource type (`document`, `fetch`, `script`, ...) or `websocket`. */
  readonly resourceType: string;
  readonly reason: BlockedReason;
  readonly severity: BlockedSeverity;
  /**
   * For `redirect_not_allowed` and `redirect_not_replayable`: the resolved redirect target,
   * capped at 2 048 characters.
   */
  readonly redirectTo?: string;
}

const WARNING_TYPES = new Set(['document', 'xhr', 'fetch', 'websocket']);

export function blockedSeverity(resourceType: string): BlockedSeverity {
  return WARNING_TYPES.has(resourceType) ? 'warning' : 'info';
}

const MAX_URL_LENGTH = 2048;

/** Removes credentials and caps the length of a URL before it is logged. */
export function urlForLog(input: string): string {
  let text = input;
  if (URL.canParse(input)) {
    const url = new URL(input);
    url.username = '';
    url.password = '';
    text = url.href;
  }
  return text.length > MAX_URL_LENGTH ? text.slice(0, MAX_URL_LENGTH) : text;
}
