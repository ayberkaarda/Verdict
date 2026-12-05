import type { JsonObject } from './pointer.js';

/** Where a document came from. */
export type OpenApiSource =
  | {
      readonly kind: 'service';
      /** Normalised origin of the service that served the document. */
      readonly origin: string;
      /** The well-known path it was served at. */
      readonly path: string;
    }
  | {
      readonly kind: 'workspace';
      /** Path relative to the workspace root, with forward slashes. */
      readonly relativePath: string;
    };

export type OpenApiMethod =
  'get' | 'put' | 'post' | 'delete' | 'options' | 'head' | 'patch' | 'trace';

export const OPENAPI_METHODS: readonly OpenApiMethod[] = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
];

export type OpenApiParameterLocation = 'path' | 'query' | 'header' | 'cookie' | 'body' | 'formData';

export type OpenApiScalar = string | number | boolean;

export interface OpenApiParameter {
  readonly name: string;
  readonly in: OpenApiParameterLocation;
  readonly required: boolean;
  /** The value from `example`, `examples`, `schema.example`, `schema.default` or `default`. */
  readonly value: OpenApiScalar | null;
}

export interface OpenApiOperation {
  readonly method: OpenApiMethod;
  /** The path template as written in the document, e.g. `/items/{id}`. */
  readonly path: string;
  readonly operationId: string | null;
  /** JSON pointer of the operation object, e.g. `#/paths/~1items~1{id}/get`. */
  readonly pointer: string;
  /** Path-level and operation-level parameters, merged; `null` when one could not be resolved. */
  readonly parameters: readonly OpenApiParameter[] | null;
  /** Why `parameters` is `null`. */
  readonly parameterIssue: string | null;
  /** The responses object (unresolved). */
  readonly responses: JsonObject;
}

export type OpenApiFlavor = 'openapi3' | 'swagger2';

export interface ParsedOpenApi {
  readonly flavor: OpenApiFlavor;
  /** The version string from `openapi` or `swagger`. */
  readonly version: string;
  /** The parsed document; never dereferenced, external references are left untouched. */
  readonly root: JsonObject;
  readonly operations: readonly OpenApiOperation[];
  /** External `$ref` values found in the document; none of them was fetched. */
  readonly externalRefs: readonly string[];
  /** `true` when the document declares `servers` (or `host`/`basePath`); they are ignored. */
  readonly serversIgnored: boolean;
}

export type OpenApiParseErrorCode =
  'too_large' | 'invalid_syntax' | 'not_openapi' | 'too_many_operations' | 'too_complex';

export type OpenApiParseResult =
  | { readonly ok: true; readonly document: ParsedOpenApi }
  | { readonly ok: false; readonly code: OpenApiParseErrorCode; readonly message: string };

/** `GET /items/{id}`: the identity of an operation in an approval set. */
export function operationKey(method: OpenApiMethod, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}
