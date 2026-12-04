// Cookie handling for hops the network policy fetches outside the browser context's own request
// context (a pinned host, fetched by address). The context's cookies for the name are sent as the
// browser would send them, and `Set-Cookie` answers are stored under the name (RFC 6265 §5.2-5.3,
// with the browser's `SameSite=Lax` default).

import { isIP } from 'node:net';

export interface ParsedCookie {
  readonly name: string;
  readonly value: string;
  /** The host for a host-only cookie, `.<domain>` for a domain cookie. */
  readonly domain: string;
  readonly path: string;
  /** Unix seconds; -1 for a session cookie. */
  readonly expires: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: 'Strict' | 'Lax' | 'None';
  /** The header deletes the cookie (a past `Expires` or a `Max-Age` of zero or less). */
  readonly expired: boolean;
}

/** The `Cookie` request header for `cookies`, or `undefined` when there are none. */
export function cookieHeader(
  cookies: readonly { readonly name: string; readonly value: string }[],
): string | undefined {
  if (cookies.length === 0) return undefined;
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

function hostOf(url: URL): string {
  const { hostname } = url;
  return (hostname.startsWith('[') ? hostname.slice(1, -1) : hostname).toLowerCase();
}

function defaultPath(url: URL): string {
  const { pathname } = url;
  if (!pathname.startsWith('/')) return '/';
  const last = pathname.lastIndexOf('/');
  return last <= 0 ? '/' : pathname.slice(0, last);
}

function sameSiteOf(value: string): ParsedCookie['sameSite'] | undefined {
  switch (value.toLowerCase()) {
    case 'strict':
      return 'Strict';
    case 'lax':
      return 'Lax';
    case 'none':
      return 'None';
    default:
      return undefined;
  }
}

/**
 * Parses one `Set-Cookie` header received for `responseUrl`. Returns `undefined` for a header
 * the browser would ignore: no `name=value` pair, or a `Domain` the response host does not match.
 */
export function parseSetCookie(
  header: string,
  responseUrl: string,
  nowMs: number,
): ParsedCookie | undefined {
  if (!URL.canParse(responseUrl)) return undefined;
  const url = new URL(responseUrl);
  const [pair = '', ...attributes] = header.split(';');
  const equals = pair.indexOf('=');
  if (equals < 0) return undefined;
  const name = pair.slice(0, equals).trim();
  const value = pair.slice(equals + 1).trim();
  if (name === '') return undefined;

  let expiresMs: number | undefined;
  let maxAge: number | undefined;
  let domain: string | undefined;
  let path: string | undefined;
  let httpOnly = false;
  let secure = false;
  let sameSite: ParsedCookie['sameSite'] = 'Lax';
  for (const attribute of attributes) {
    const separator = attribute.indexOf('=');
    const key = (separator < 0 ? attribute : attribute.slice(0, separator)).trim().toLowerCase();
    const text = separator < 0 ? '' : attribute.slice(separator + 1).trim();
    switch (key) {
      case 'expires': {
        const parsed = Date.parse(text);
        if (!Number.isNaN(parsed)) expiresMs = parsed;
        break;
      }
      case 'max-age':
        if (/^-?\d+$/.test(text)) maxAge = Number(text);
        break;
      case 'domain': {
        const bare = text.replace(/^\./, '').toLowerCase();
        if (bare !== '') domain = bare;
        break;
      }
      case 'path':
        if (text.startsWith('/')) path = text;
        break;
      case 'secure':
        secure = true;
        break;
      case 'httponly':
        httpOnly = true;
        break;
      case 'samesite':
        sameSite = sameSiteOf(text) ?? sameSite;
        break;
      default:
        break;
    }
  }

  const host = hostOf(url);
  if (domain !== undefined && host !== domain && !host.endsWith(`.${domain}`)) return undefined;
  let expires = -1;
  let expired = false;
  if (maxAge !== undefined) {
    expired = maxAge <= 0;
    expires = Math.floor(nowMs / 1000) + maxAge;
  } else if (expiresMs !== undefined) {
    expired = expiresMs <= nowMs;
    expires = Math.floor(expiresMs / 1000);
  }
  return {
    name,
    value,
    // An address host only ever gets host-only cookies.
    domain: domain === undefined || isIP(host) !== 0 ? host : `.${domain}`,
    path: path ?? defaultPath(url),
    expires,
    httpOnly,
    secure,
    sameSite,
    expired,
  };
}
