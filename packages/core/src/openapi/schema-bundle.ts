import { OPENAPI_MAX_BUNDLED_DEFINITIONS, OPENAPI_MAX_REF_DEPTH } from './limits.js';
import {
  isJsonObject,
  parseInternalRef,
  resolveTokens,
  type JsonObject,
  type JsonValue,
} from './pointer.js';
import type { OpenApiFlavor } from './types.js';

// Turns an OpenAPI response schema into a self-contained JSON Schema for ajv. Every internal
// `$ref` target becomes an entry under `definitions` (so recursive schemas stay finite) and the
// reference is rewritten to point at it. Unresolved references make the bundle unusable and are
// listed without fetching them. OpenAPI 3.0 `nullable` and Swagger `x-nullable` are
// mapped to a `null` type. Keywords that would change how ajv resolves references (`$id`,
// `$schema`, anchors) are dropped.

export type BundleResult =
  | {
      readonly ok: true;
      readonly schema: JsonObject;
    }
  | { readonly ok: false; readonly message: string; readonly unresolved?: readonly string[] };

/** Values under these keys are data, not schemas: copied as they are. */
const DATA_KEYWORDS = new Set(['example', 'examples', 'default', 'enum', 'const', 'x-example']);
/** Keywords dropped because they would move ajv's base URI or resolution scope. */
const DROPPED_KEYWORDS = new Set([
  '$id',
  '$schema',
  '$anchor',
  '$dynamicAnchor',
  '$recursiveAnchor',
  '$comment',
]);

class BundleError extends Error {}

export function bundleSchema(
  root: JsonObject,
  schema: JsonValue,
  flavor: OpenApiFlavor,
): BundleResult {
  if (typeof schema !== 'boolean' && !isJsonObject(schema)) {
    return { ok: false, message: 'The response schema is neither an object nor a boolean' };
  }
  const keys = new Map<string, string>();
  const definitions: Record<string, JsonValue> = {};
  const queue: { ref: string; key: string; target: JsonValue; depth: number }[] = [];
  const unresolved = new Set<string>();

  const keyFor = (ref: string, target: JsonValue, depth: number): string => {
    const existing = keys.get(ref);
    if (existing !== undefined) return existing;
    if (keys.size >= OPENAPI_MAX_BUNDLED_DEFINITIONS) {
      throw new BundleError('The response schema references too many definitions');
    }
    if (depth > OPENAPI_MAX_REF_DEPTH) {
      throw new BundleError(`$ref depth exceeds ${String(OPENAPI_MAX_REF_DEPTH)}`);
    }
    const key = `d${String(keys.size)}`;
    keys.set(ref, key);
    queue.push({ ref, key, target, depth });
    return key;
  };

  const transform = (node: JsonValue, depth: number): JsonValue => {
    if (Array.isArray(node)) {
      return (node as readonly JsonValue[]).map((child) => transform(child, depth));
    }
    if (!isJsonObject(node)) return node;
    const ref = node['$ref'];
    if (typeof ref === 'string') {
      const tokens = parseInternalRef(ref);
      const target = tokens === null ? undefined : resolveTokens(root, tokens);
      if (target === undefined) {
        unresolved.add(ref);
        return false;
      }
      return { $ref: `#/definitions/${keyFor(ref, target, depth + 1)}` };
    }
    const out: Record<string, JsonValue> = {};
    for (const [name, value] of Object.entries(node)) {
      if (name === '$dynamicRef' || name === '$recursiveRef') {
        unresolved.add(typeof value === 'string' ? value : name);
        continue;
      }
      if (DROPPED_KEYWORDS.has(name)) continue;
      out[name] = DATA_KEYWORDS.has(name) ? value : transform(value, depth);
    }
    const nullable =
      (flavor === 'openapi3' && node['nullable'] === true) || node['x-nullable'] === true;
    if (nullable) {
      const type = out['type'];
      if (typeof type === 'string') out['type'] = [type, 'null'];
      const values = out['enum'];
      if (Array.isArray(values) && !(values as readonly JsonValue[]).includes(null)) {
        out['enum'] = [...(values as readonly JsonValue[]), null];
      }
    }
    return out;
  };

  try {
    const top = transform(schema, 0);
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      definitions[next.key] = transform(next.target, next.depth);
    }
    if (unresolved.size > 0) {
      return {
        ok: false,
        message: 'The response schema has unresolved references',
        unresolved: [...unresolved],
      };
    }
    return {
      ok: true,
      schema: { definitions, allOf: [top] },
    };
  } catch (error) {
    if (error instanceof BundleError) return { ok: false, message: error.message };
    if (error instanceof RangeError)
      return { ok: false, message: 'The schema is too deeply nested' };
    throw error;
  }
}
