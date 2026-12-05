import { createHash } from 'node:crypto';
import { AppPathSchema, TestSpecSchema, type TestSpec } from '@verdict/shared';
import { normaliseOrigin } from '../network/origin-set.js';
import { OPENAPI_MAX_API_GET_SPECS } from './limits.js';
import { buildSchemaRef, documentedSuccess } from './responses.js';
import {
  operationKey,
  type OpenApiOperation,
  type OpenApiParameter,
  type ParsedOpenApi,
} from './types.js';

// OpenApiSpecFactory (SPEC §9.4). For every GET operation whose required parameters can be
// filled from `example` or `default` values it emits one `api_get` spec. A representative 2xx
// status identifies the spec, while the runner validates the actual documented response. Non-GET
// operations are listed in the checklist as never called.
//
// Identity is deterministic: the slug hashes the `schemaRef` (service origin + operation +
// response), so the same operation on the same origin gets the same slug and the same steps in
// every run and dedupes with its kept spec, while the same operation on another origin is a
// distinct spec.

const SLUG_MAX = 80;
const HASH_LENGTH = 10;
const TITLE_MAX = 120;

export type OperationIneligibleReason =
  | 'not_get'
  | 'parameters_unresolved'
  | 'parameter_without_value'
  | 'unsupported_parameter'
  | 'no_documented_2xx'
  | 'invalid_path'
  | 'schema_ref_too_long';

/** One row of the approval checklist (and of the factory's report). */
export interface OpenApiChecklistEntry {
  /** `GET /items/{id}`. */
  readonly key: string;
  readonly method: string;
  readonly path: string;
  readonly operationId: string | null;
  /** The path template has parameters (`{...}`) or the operation needs a required parameter. */
  readonly hasParameters: boolean;
  /** Pre-checked in the approval UI: eligible and without parameters (SPEC §9.4). */
  readonly defaultChecked: boolean;
  /** `null` when an `api_get` spec can be built. */
  readonly ineligible: OperationIneligibleReason | null;
}

/** A generated spec and the binding the runner re-checks before every execution. */
export interface ApiGetCandidate {
  readonly spec: TestSpec;
  readonly origin: string;
  readonly operationKey: string;
}

export type OpenApiApprovalMode =
  /** Managed launch of a trusted workspace: every eligible GET operation runs. */
  | { readonly kind: 'all' }
  /** Attached or reused service: only the approved operation keys run. */
  | { readonly kind: 'approved'; readonly operations: ReadonlySet<string> };

export interface BuildApiGetSpecsOptions {
  /** The service origin every request goes to (never a `servers` entry). */
  readonly origin: string;
  readonly approval: OpenApiApprovalMode;
  /** Defaults to 200 (SPEC §9.4). */
  readonly maxSpecs?: number;
}

export interface BuildApiGetSpecsResult {
  readonly candidates: readonly ApiGetCandidate[];
  /** Every operation with its eligibility; GET operations first, sorted by path. */
  readonly checklist: readonly OpenApiChecklistEntry[];
  /** Eligible and approved operations left out by the per-run cap. */
  readonly truncated: number;
}

type FilledPath =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: OperationIneligibleReason };

/** Fills path and required query parameters; `null`-valued required ones make it ineligible. */
function fillPath(template: string, parameters: readonly OpenApiParameter[]): FilledPath {
  if (/[?#]/.test(template)) return { ok: false, reason: 'invalid_path' };
  let path = template;
  const query = new URLSearchParams();
  for (const parameter of parameters) {
    if (!parameter.required) continue;
    if (parameter.in !== 'path' && parameter.in !== 'query') {
      return { ok: false, reason: 'unsupported_parameter' };
    }
    if (parameter.value === null || String(parameter.value) === '') {
      return { ok: false, reason: 'parameter_without_value' };
    }
    if (parameter.in === 'path') {
      // A dot segment would be normalised away and reach a different path.
      if (parameter.value === '.' || parameter.value === '..') {
        return { ok: false, reason: 'invalid_path' };
      }
      const placeholder = `{${parameter.name}}`;
      if (!path.includes(placeholder)) continue;
      try {
        path = path.replaceAll(placeholder, encodeURIComponent(String(parameter.value)));
      } catch {
        return { ok: false, reason: 'invalid_path' };
      }
    } else {
      query.append(parameter.name, String(parameter.value));
    }
  }
  if (/[{}]/.test(path)) return { ok: false, reason: 'parameter_without_value' };
  const search = query.toString();
  const full = search === '' ? path : `${path}?${search}`;
  if (!AppPathSchema.safeParse(full).success) return { ok: false, reason: 'invalid_path' };
  const resolved = new URL(full, 'http://localhost');
  if (`${resolved.pathname}${resolved.search}` !== full) {
    return { ok: false, reason: 'invalid_path' };
  }
  return { ok: true, path: full };
}

/** The concrete request path shared by the factory and the current-document execution check. */
export function operationRequestPath(operation: OpenApiOperation): FilledPath {
  return operation.parameters === null
    ? { ok: false, reason: 'parameters_unresolved' }
    : fillPath(operation.path, operation.parameters);
}

function hasParameters(operation: OpenApiOperation): boolean {
  if (/[{}]/.test(operation.path)) return true;
  return (operation.parameters ?? []).some((parameter) => parameter.required);
}

export function apiGetSlug(path: string, schemaRef: string): string {
  const hash = createHash('sha256').update(schemaRef).digest('hex').slice(0, HASH_LENGTH);
  const readable =
    path
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'root';
  const room = SLUG_MAX - 'api-get-'.length - HASH_LENGTH - 1;
  const head = readable.slice(0, room).replace(/-+$/, '');
  return `api-get-${head === '' ? 'root' : head}-${hash}`;
}

interface Evaluated {
  readonly entry: OpenApiChecklistEntry;
  readonly spec: TestSpec | null;
}

function evaluate(origin: string, operation: OpenApiOperation): Evaluated {
  const key = operationKey(operation.method, operation.path);
  const base = {
    key,
    method: operation.method.toUpperCase(),
    path: operation.path,
    operationId: operation.operationId,
    hasParameters: hasParameters(operation),
  };
  const reject = (reason: OperationIneligibleReason): Evaluated => ({
    entry: { ...base, defaultChecked: false, ineligible: reason },
    spec: null,
  });

  if (operation.method !== 'get') return reject('not_get');
  if (operation.parameters === null) return reject('parameters_unresolved');
  const success = documentedSuccess(operation);
  if (success === null) return reject('no_documented_2xx');
  const filled = operationRequestPath(operation);
  if (!filled.ok) return reject(filled.reason);
  const schemaRef = buildSchemaRef(origin, operation.path, success.code);
  if (schemaRef === null) return reject('schema_ref_too_long');

  const parsed = TestSpecSchema.safeParse({
    slug: apiGetSlug(operation.path, schemaRef),
    title: `API GET ${operation.path}`.slice(0, TITLE_MAX),
    category: 'api',
    priority: 'p1',
    requiresAuth: false,
    origin: 'openapi',
    steps: [{ action: 'api_get', path: filled.path, expectStatus: success.status, schemaRef }],
  });
  if (!parsed.success) return reject('invalid_path');
  return {
    entry: { ...base, defaultChecked: !base.hasParameters, ineligible: null },
    spec: parsed.data,
  };
}

function compareOperations(a: OpenApiOperation, b: OpenApiOperation): number {
  const aGet = a.method === 'get' ? 0 : 1;
  const bGet = b.method === 'get' ? 0 : 1;
  if (aGet !== bGet) return aGet - bGet;
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return a.method < b.method ? -1 : a.method > b.method ? 1 : 0;
}

/** The approval checklist of a document: method + path, defaults per SPEC §9.4. */
export function buildApprovalChecklist(
  document: ParsedOpenApi,
  origin: string,
): OpenApiChecklistEntry[] {
  const normalised = normaliseOrigin(origin);
  return [...document.operations]
    .sort(compareOperations)
    .map((operation) => evaluate(normalised, operation).entry);
}

/** OpenApiSpecFactory: builds the `api_get` specs of a document for one service origin. */
export function buildApiGetSpecs(
  document: ParsedOpenApi,
  options: BuildApiGetSpecsOptions,
): BuildApiGetSpecsResult {
  const origin = normaliseOrigin(options.origin);
  const limit = Math.max(
    0,
    Math.min(options.maxSpecs ?? OPENAPI_MAX_API_GET_SPECS, OPENAPI_MAX_API_GET_SPECS),
  );
  const checklist: OpenApiChecklistEntry[] = [];
  const candidates: ApiGetCandidate[] = [];
  const slugs = new Set<string>();
  let truncated = 0;
  for (const operation of [...document.operations].sort(compareOperations)) {
    const { entry, spec } = evaluate(origin, operation);
    checklist.push(entry);
    if (spec === null) continue;
    if (options.approval.kind === 'approved' && !options.approval.operations.has(entry.key))
      continue;
    if (slugs.has(spec.slug)) continue;
    if (candidates.length >= limit) {
      truncated += 1;
      continue;
    }
    slugs.add(spec.slug);
    candidates.push({ spec, origin, operationKey: entry.key });
  }
  return { candidates, checklist, truncated };
}
