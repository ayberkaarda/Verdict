import { OPENAPI_MAX_SCHEMA_REF_LENGTH } from './limits.js';
import { isJsonObject, parseInternalRef, toPointer, type JsonValue } from './pointer.js';
import { followRef } from './refs.js';
import { normaliseOrigin } from '../network/origin-set.js';
import type { OpenApiOperation, ParsedOpenApi } from './types.js';

// Documented responses and the `schemaRef` that binds an `api_get` spec to its service origin and
// operation. A `schemaRef` is a JSON reference to the response object in the source document,
// prefixed with the service origin: `http://127.0.0.1:3201#/paths/~1items/get/responses/200`.
// The origin part is what the runner checks against the current `OriginSet`; the pointer names
// the operation (for the approval check) and the response used to identify the spec.

/** The lowest documented 2xx status (an explicit code first, then `2XX` as 200). */
export function documentedSuccess(
  operation: OpenApiOperation,
): { readonly code: string; readonly status: number } | null {
  let best: { code: string; status: number } | null = null;
  for (const code of Object.keys(operation.responses)) {
    if (!/^2[0-9]{2}$/.test(code)) continue;
    const status = Number(code);
    if (best === null || status < best.status) best = { code, status };
  }
  if (best !== null) return best;
  for (const code of Object.keys(operation.responses)) {
    if (code.toUpperCase() === '2XX') return { code, status: 200 };
  }
  return null;
}

/** The documented response for the actual successful status, preferring an explicit code. */
export function matchSuccessResponse(
  operation: OpenApiOperation,
  status: number,
): JsonValue | undefined {
  if (status < 200 || status > 299) return undefined;
  const exact = operation.responses[String(status)];
  if (exact !== undefined) return exact;
  const range = Object.keys(operation.responses).find((code) => code.toUpperCase() === '2XX');
  return range === undefined ? undefined : operation.responses[range];
}

function isJsonMediaType(name: string): boolean {
  const base = name.split(';')[0]?.trim().toLowerCase() ?? '';
  return base === 'application/json' || /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(base);
}

export type ResponseSchemaResult =
  | { readonly ok: true; readonly schema: JsonValue | null }
  | { readonly ok: false; readonly message: string };

/**
 * The JSON body schema of a response object, or `null` when the response documents no JSON body
 * (then only the status is checked).
 */
export function responseSchema(document: ParsedOpenApi, response: JsonValue): ResponseSchemaResult {
  const resolved = followRef(document.root, response);
  if (!resolved.ok) return { ok: false, message: resolved.message };
  const value = resolved.value;
  if (!isJsonObject(value)) return { ok: false, message: 'The response is not an object' };
  if (document.flavor === 'swagger2') {
    const schema = value['schema'];
    if (schema === null) return { ok: false, message: 'The response schema is null' };
    return { ok: true, schema: schema ?? null };
  }
  const content = value['content'];
  if (content === undefined) return { ok: true, schema: null };
  if (!isJsonObject(content)) return { ok: false, message: 'The response content is not an object' };
  const names = Object.keys(content);
  const chosen =
    names.find((name) => name.split(';')[0]?.trim().toLowerCase() === 'application/json') ??
    names.find(isJsonMediaType);
  if (chosen === undefined) return { ok: true, schema: null };
  const media = followRef(document.root, content[chosen]);
  if (!media.ok) return { ok: false, message: media.message };
  if (!isJsonObject(media.value)) {
    return { ok: false, message: 'The JSON media type is not an object' };
  }
  const schema = media.value['schema'];
  if (schema === null) return { ok: false, message: 'The response schema is null' };
  return { ok: true, schema: schema ?? null };
}

export interface SchemaRefParts {
  /** Normalised service origin. */
  readonly origin: string;
  /** The operation's path template. */
  readonly path: string;
  /** The response code key (`200`, `2XX`). */
  readonly code: string;
  /** JSON pointer of the response object. */
  readonly pointer: string;
}

export function buildSchemaRef(origin: string, path: string, code: string): string | null {
  const ref = `${normaliseOrigin(origin)}${toPointer(['paths', path, 'get', 'responses', code])}`;
  return ref.length <= OPENAPI_MAX_SCHEMA_REF_LENGTH ? ref : null;
}

/** Splits a `schemaRef`; `null` unless it is an origin plus a GET response pointer. */
export function parseSchemaRef(schemaRef: string): SchemaRefParts | null {
  const hash = schemaRef.indexOf('#');
  if (hash <= 0) return null;
  const originPart = schemaRef.slice(0, hash);
  const pointer = schemaRef.slice(hash);
  let origin: string;
  try {
    origin = normaliseOrigin(originPart);
  } catch {
    return null;
  }
  if (origin !== originPart) return null;
  const tokens = parseInternalRef(pointer);
  if (tokens?.length !== 5) return null;
  const [paths, path, method, responses, code] = tokens;
  if (
    paths !== 'paths' ||
    method !== 'get' ||
    responses !== 'responses' ||
    path === undefined ||
    !path.startsWith('/') ||
    code === undefined
  ) {
    return null;
  }
  return { origin, path, code, pointer };
}
