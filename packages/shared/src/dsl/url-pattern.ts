// URL pattern grammar and matcher (SPEC §5.1).
//
//   pattern  = path [ "?" query ]
//   path     = "/" [ segment *( "/" segment ) ] [ "/**" ]
//   segment  = 1*pchar | "*"            ; "*" matches exactly one non-empty segment
//   query    = *qchar                   ; compared literally, byte for byte
//   pchar    = any printable ASCII except "/", "?", "#", "*", "\", space
//   qchar    = any printable ASCII except "#", space
//
// No regular expressions and no glob library: parsing and matching are single left-to-right
// passes, so matching runs in O(len(pattern) + len(candidate)). Both sides are length-bounded.

/** Longest accepted pattern, in characters. */
export const URL_PATTERN_MAX_LENGTH = 200;
/** Most path segments in a pattern; a trailing `**` counts as one. */
export const URL_PATTERN_MAX_SEGMENTS = 32;
/** Candidates (pathname plus `?search`) longer than this never match. */
export const URL_CANDIDATE_MAX_LENGTH = 2048;

export type UrlPatternSegment =
  { readonly kind: 'literal'; readonly value: string } | { readonly kind: 'any' };

/** A parsed pattern. Build it with {@link parseUrlPattern}. */
export interface ParsedUrlPattern {
  readonly source: string;
  readonly segments: readonly UrlPatternSegment[];
  /** A trailing `/**`: zero or more remaining segments. */
  readonly rest: boolean;
  /** The literal query after `?`, or `null` when the candidate's query is ignored. */
  readonly query: string | null;
}

export type UrlPatternParseResult =
  | { readonly ok: true; readonly pattern: ParsedUrlPattern }
  | { readonly ok: false; readonly error: string };

const SLASH = 0x2f;
const QUESTION = 0x3f;
const HASH = 0x23;
const STAR = 0x2a;
const BACKSLASH = 0x5c;

function isPrintableAscii(code: number): boolean {
  return code > 0x20 && code < 0x7f;
}

function isPchar(code: number): boolean {
  return (
    isPrintableAscii(code) &&
    code !== SLASH &&
    code !== QUESTION &&
    code !== HASH &&
    code !== STAR &&
    code !== BACKSLASH
  );
}

function isQchar(code: number): boolean {
  return isPrintableAscii(code) && code !== HASH;
}

const fail = (error: string): UrlPatternParseResult => ({ ok: false, error });

/** Parses a pattern in one pass. Never throws. */
export function parseUrlPattern(source: string): UrlPatternParseResult {
  if (source.length === 0) return fail('pattern is empty');
  if (source.length > URL_PATTERN_MAX_LENGTH) {
    return fail(`pattern is longer than ${String(URL_PATTERN_MAX_LENGTH)} characters`);
  }
  if (source.charCodeAt(0) !== SLASH) return fail('pattern must start with "/"');

  const queryAt = source.indexOf('?');
  const pathEnd = queryAt === -1 ? source.length : queryAt;
  let query: string | null = null;
  if (queryAt !== -1) {
    for (let i = queryAt + 1; i < source.length; i += 1) {
      if (!isQchar(source.charCodeAt(i))) return fail(`invalid query character at ${String(i)}`);
    }
    query = source.slice(queryAt + 1);
  }

  const segments: UrlPatternSegment[] = [];
  let rest = false;
  // The path is "/" alone, or "/" followed by segments separated by "/".
  if (pathEnd > 1) {
    let start = 1;
    while (start <= pathEnd) {
      let end = start;
      while (end < pathEnd && source.charCodeAt(end) !== SLASH) end += 1;
      if (end === start) return fail(`empty segment at ${String(start)}`);
      if (rest) return fail('"/**" may only appear at the end');
      if (segments.length + 1 > URL_PATTERN_MAX_SEGMENTS) {
        return fail(`pattern has more than ${String(URL_PATTERN_MAX_SEGMENTS)} segments`);
      }
      const length = end - start;
      if (
        length === 2 &&
        source.charCodeAt(start) === STAR &&
        source.charCodeAt(start + 1) === STAR
      ) {
        rest = true;
        // Counted against the segment limit like any other segment.
        segments.push({ kind: 'any' });
      } else if (length === 1 && source.charCodeAt(start) === STAR) {
        segments.push({ kind: 'any' });
      } else {
        for (let i = start; i < end; i += 1) {
          const code = source.charCodeAt(i);
          if (code === STAR) return fail(`partial wildcard at ${String(i)}`);
          if (!isPchar(code)) return fail(`invalid path character at ${String(i)}`);
        }
        segments.push({ kind: 'literal', value: source.slice(start, end) });
      }
      start = end + 1;
    }
  }
  if (rest) segments.pop();
  return { ok: true, pattern: { source, segments, rest, query } };
}

/** `true` if `source` is a valid pattern (SPEC §5.1). */
export function isValidUrlPattern(source: string): boolean {
  return parseUrlPattern(source).ok;
}

/** Splits a candidate into pathname and search (without `?`); `null` search means none. */
function splitCandidate(candidate: string): { pathname: string; search: string | null } {
  const hashAt = candidate.indexOf('#');
  const withoutHash = hashAt === -1 ? candidate : candidate.slice(0, hashAt);
  const queryAt = withoutHash.indexOf('?');
  return queryAt === -1
    ? { pathname: withoutHash, search: null }
    : { pathname: withoutHash.slice(0, queryAt), search: withoutHash.slice(queryAt + 1) };
}

/**
 * Matches `candidate` against `pattern`. The candidate is a URL's `pathname` optionally followed
 * by its `search` (callers pass `url.pathname + url.search`); a fragment is ignored.
 * Invalid patterns, candidates that do not start with "/" and candidates longer than
 * {@link URL_CANDIDATE_MAX_LENGTH} never match.
 */
export function matchUrlPattern(pattern: string | ParsedUrlPattern, candidate: string): boolean {
  let parsed: ParsedUrlPattern;
  if (typeof pattern === 'string') {
    const result = parseUrlPattern(pattern);
    if (!result.ok) return false;
    parsed = result.pattern;
  } else {
    parsed = pattern;
  }
  if (candidate.length === 0 || candidate.length > URL_CANDIDATE_MAX_LENGTH) return false;
  if (candidate.charCodeAt(0) !== SLASH) return false;
  const { pathname, search } = splitCandidate(candidate);

  if (parsed.query !== null && (search ?? '') !== parsed.query) return false;

  // Walk candidate segments left to right. "/" alone has zero segments; "/a/" has "a" and "".
  let pos = 1;
  let remaining = pathname.length > 1;
  for (const segment of parsed.segments) {
    if (!remaining) return false;
    let end = pathname.indexOf('/', pos);
    if (end === -1) end = pathname.length;
    if (segment.kind === 'any') {
      if (end === pos) return false;
    } else if (end - pos !== segment.value.length || !pathname.startsWith(segment.value, pos)) {
      return false;
    }
    if (end === pathname.length) {
      remaining = false;
    } else {
      pos = end + 1;
    }
  }
  return parsed.rest || !remaining;
}
