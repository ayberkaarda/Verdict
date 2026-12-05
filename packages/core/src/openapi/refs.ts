import { OPENAPI_MAX_REF_DEPTH } from './limits.js';
import {
  isJsonObject,
  parseInternalRef,
  resolveTokens,
  type JsonObject,
  type JsonValue,
} from './pointer.js';

// Lazy, bounded `$ref` following. Only same-document references are resolved; a chain longer
// than the depth cap, a reference into nothing and any external reference (file or URL) are
// reported instead, and nothing is ever fetched.

export type FollowRefResult =
  | { readonly ok: true; readonly value: JsonValue; readonly hops: number }
  | {
      readonly ok: false;
      readonly reason: 'external' | 'missing' | 'depth';
      readonly message: string;
    };

function refOf(value: JsonValue | undefined): string | null {
  if (!isJsonObject(value)) return null;
  const ref = value['$ref'];
  return typeof ref === 'string' ? ref : null;
}

/** Follows `$ref` hops from `value` until a non-reference value is reached. */
export function followRef(
  root: JsonObject,
  value: JsonValue | undefined,
  maxDepth: number = OPENAPI_MAX_REF_DEPTH,
): FollowRefResult {
  let current: JsonValue | undefined = value;
  let hops = 0;
  for (;;) {
    if (current === undefined) return { ok: false, reason: 'missing', message: 'Missing value' };
    const ref = refOf(current);
    if (ref === null) return { ok: true, value: current, hops };
    if (hops >= maxDepth) {
      return {
        ok: false,
        reason: 'depth',
        message: `$ref chain deeper than ${String(maxDepth)}`,
      };
    }
    const tokens = parseInternalRef(ref);
    if (tokens === null) {
      return { ok: false, reason: 'external', message: 'External $ref is not resolved' };
    }
    current = resolveTokens(root, tokens);
    hops += 1;
    if (current === undefined) {
      return { ok: false, reason: 'missing', message: '$ref points at nothing' };
    }
  }
}
