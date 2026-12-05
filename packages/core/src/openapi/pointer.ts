// JSON Pointer (RFC 6901) helpers for internal `$ref`s ("#/components/schemas/Item"). Only
// same-document references are ever followed; anything else is reported as external.

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function escapePointerToken(token: string): string {
  return token.replaceAll('~', '~0').replaceAll('/', '~1');
}

export function unescapePointerToken(token: string): string {
  return token.replaceAll('~1', '/').replaceAll('~0', '~');
}

/**
 * `#/a/b` from `['a', 'b']`. `%` is percent-encoded so that {@link parseInternalRef}, which
 * decodes the URI fragment form, reads the same tokens back.
 */
export function toPointer(tokens: readonly string[]): string {
  return `#${tokens.map((token) => `/${escapePointerToken(token).replaceAll('%', '%25')}`).join('')}`;
}

/** `true` for a same-document reference (`#` or `#/...`). */
export function isInternalRef(ref: string): boolean {
  return ref === '#' || ref.startsWith('#/');
}

/** The tokens of an internal reference, or `null` when it is not one (or is malformed). */
export function parseInternalRef(ref: string): string[] | null {
  if (!isInternalRef(ref)) return null;
  if (ref === '#') return [];
  const raw = ref.slice(2).split('/');
  try {
    return raw.map((token) => unescapePointerToken(decodeURIComponent(token)));
  } catch {
    return null;
  }
}

/** Resolves pointer tokens against `root`; `undefined` when a token does not exist. */
export function resolveTokens(root: JsonValue, tokens: readonly string[]): JsonValue | undefined {
  let current: JsonValue | undefined = root;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
      current = (current as readonly JsonValue[])[Number(token)];
    } else if (isJsonObject(current)) {
      if (!Object.hasOwn(current, token)) return undefined;
      current = current[token];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}
