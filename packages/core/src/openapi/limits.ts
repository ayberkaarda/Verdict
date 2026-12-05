// Parsing and execution limits of the OpenAPI smoke (SPEC §9.4). A document from the running app
// or the workspace is untrusted input, so every dimension that could grow is capped.

/** Largest accepted document, in bytes (text before parsing). */
export const OPENAPI_MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
/** Most operations (every method of every path) a document may declare. */
export const OPENAPI_MAX_OPERATIONS = 2000;
/** Longest chain of `$ref` hops followed from any schema or parameter. */
export const OPENAPI_MAX_REF_DEPTH = 32;
/** Most `api_get` specs emitted per run. */
export const OPENAPI_MAX_API_GET_SPECS = 200;
/** Schema compilation plus validation of one response body. */
export const OPENAPI_VALIDATION_TIMEOUT_MS = 2000;
/** Largest response body read by the runner. */
export const OPENAPI_MAX_RESPONSE_BYTES = 1024 * 1024;
/** Time allowed for one `api_get` request. */
export const OPENAPI_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Most JSON nodes walked in a parsed document. YAML aliases can make a small text expand into a
 * huge tree when walked naively; a 5 MB JSON text stays well below this.
 */
export const OPENAPI_MAX_NODES = 2_000_000;
/** Most component definitions bundled into one response schema. */
export const OPENAPI_MAX_BUNDLED_DEFINITIONS = 1000;
/** `schemaRef` length allowed by the DSL. */
export const OPENAPI_MAX_SCHEMA_REF_LENGTH = 200;
