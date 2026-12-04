import { AppPathSchema } from '@verdict/shared';

// OriginSet (SPEC §4.4): the verified origins a run may contact. An origin is
// `scheme://host:port` with scheme http or https, a normalised host (lowercase, IDNA, IPv6
// brackets) and an explicit port. Loopback alone is not an authorisation boundary: another
// local port is a different origin.

/** Hosts that are bind addresses, never destinations (WHATWG URL normalises their spellings). */
const BIND_ALL_HOSTS = new Set(['0.0.0.0', '[::]']);

const DEFAULT_PORTS: Readonly<Record<string, string>> = { 'http:': '80', 'https:': '443' };

export class OriginError extends Error {
  override readonly name = 'OriginError';
}

function parseUrl(input: string | URL): URL {
  if (input instanceof URL) return new URL(input.href);
  if (!URL.canParse(input)) throw new OriginError('Not an absolute URL');
  return new URL(input);
}

/** Maps a WebSocket URL to the HTTP origin that governs it (`ws` → `http`, `wss` → `https`). */
function httpScheme(protocol: string): string | null {
  switch (protocol) {
    case 'http:':
    case 'ws:':
      return 'http:';
    case 'https:':
    case 'wss:':
      return 'https:';
    default:
      return null;
  }
}

function originOf(url: URL, host: string): string {
  const scheme = httpScheme(url.protocol);
  if (scheme === null) throw new OriginError(`Unsupported scheme ${url.protocol}`);
  const port = url.port === '' ? DEFAULT_PORTS[scheme] : url.port;
  if (port === undefined) throw new OriginError('No port');
  return `${scheme}//${host}:${port}`;
}

/**
 * The normalised origin of a destination URL, or `null` when the URL can never be a
 * destination (unsupported scheme, a bind-all host such as `0.0.0.0` or `::`, or unparseable).
 * `ws:`/`wss:` URLs map to their `http:`/`https:` origin.
 */
export function destinationOrigin(input: string | URL): string | null {
  let url: URL;
  try {
    url = parseUrl(input);
  } catch {
    return null;
  }
  if (httpScheme(url.protocol) === null) return null;
  if (BIND_ALL_HOSTS.has(url.hostname) || url.hostname === '') return null;
  return originOf(url, url.hostname);
}

/**
 * Normalises a service or attach address into an origin. A bind-all host (`0.0.0.0`, `::`)
 * reported by a dev server becomes `localhost`. Throws {@link OriginError} for anything that is
 * not a plain http(s) origin: other schemes, credentials, an empty host.
 */
export function normaliseOrigin(input: string | URL): string {
  const url = parseUrl(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OriginError(`Unsupported scheme ${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') throw new OriginError('Credentials in URL');
  if (url.hostname === '') throw new OriginError('Empty host');
  const host = BIND_ALL_HOSTS.has(url.hostname) ? 'localhost' : url.hostname;
  return originOf(url, host);
}

export type ResolveAppPathResult =
  | { readonly ok: true; readonly url: URL }
  | {
      readonly ok: false;
      readonly reason: 'invalid_path' | 'origin_not_allowed';
      readonly message: string;
    };

/** An immutable-by-default set of verified origins; `add` is for explicit user additions. */
export class OriginSet {
  readonly #origins = new Set<string>();

  constructor(origins: Iterable<string | URL> = []) {
    for (const origin of origins) this.add(origin);
  }

  /** Adds an origin after normalising it; returns the normalised form. */
  add(origin: string | URL): string {
    const normalised = normaliseOrigin(origin);
    this.#origins.add(normalised);
    return normalised;
  }

  /** `true` if the URL's resolved origin is in the set. `ws:`/`wss:` map to `http:`/`https:`. */
  has(url: string | URL): boolean {
    const origin = destinationOrigin(url);
    return origin !== null && this.#origins.has(origin);
  }

  get size(): number {
    return this.#origins.size;
  }

  /** The normalised origins, in insertion order. */
  list(): readonly string[] {
    return [...this.#origins];
  }

  /**
   * Resolves a spec's navigation path against `entryOrigin` and checks the **resolved** origin
   * (SPEC §4.4). The path must be a relative app path: starts with "/", not "//" or "/\", no
   * backslash, whitespace, control character or scheme.
   */
  resolveAppPath(path: string, entryOrigin: string | URL): ResolveAppPathResult {
    if (!AppPathSchema.safeParse(path).success) {
      return { ok: false, reason: 'invalid_path', message: 'Not a relative app path' };
    }
    const base = normaliseOrigin(entryOrigin);
    const url = new URL(path, `${base}/`);
    if (!this.has(url)) {
      return { ok: false, reason: 'origin_not_allowed', message: 'Resolved origin is not allowed' };
    }
    return { ok: true, url };
  }
}
