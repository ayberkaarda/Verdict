import { parentPort, workerData } from 'node:worker_threads';
import SwaggerParser from '@apidevtools/swagger-parser';
import { OPENAPI_MAX_NODES, OPENAPI_MAX_OPERATIONS } from './limits.js';
import {
  isInternalRef,
  isJsonObject,
  toPointer,
  type JsonObject,
  type JsonValue,
} from './pointer.js';
import { followRef } from './refs.js';
import {
  OPENAPI_METHODS,
  type OpenApiFlavor,
  type OpenApiOperation,
  type OpenApiParameter,
  type OpenApiParameterLocation,
  type OpenApiParseErrorCode,
  type OpenApiParseResult,
  type OpenApiScalar,
} from './types.js';

// Safe OpenAPI parsing (SPEC §9.4). The document is untrusted:
// - its size is checked before parsing (≤ 5 MB) and the parsed tree is walked once with a node
//   budget and a nesting cap, so YAML aliases cannot expand into an unbounded tree;
// - `swagger-parser` runs with `resolve: { external: false }` and with its file and HTTP
//   resolvers switched off; the text is handed to it from memory under a placeholder URL, so
//   neither a file nor a URL `$ref` is ever read. Internal references are followed lazily, with
//   the depth cap of `refs.ts`, by whoever needs them;
// - `servers` (and Swagger 2 `host`/`basePath`) are never read: requests always go to the origin
//   the document came from;
// - more than 2 000 operations rejects the document.

/** Placeholder location of an in-memory document; nothing is fetched from it. */
const MEMORY_URL = 'https://openapi-document.invalid/document.yaml';

const MAX_NESTING = 256;
const MAX_EXTERNAL_REFS_LISTED = 100;

const PARAMETER_LOCATIONS = new Set<string>([
  'path',
  'query',
  'header',
  'cookie',
  'body',
  'formData',
]);

interface WalkSummary {
  readonly externalRefs: string[];
}

/** Walks the tree once; `null` when it exceeds the node budget or the nesting cap. */
function walkBounded(root: JsonValue): WalkSummary | null {
  const externalRefs = new Set<string>();
  const stack: { value: JsonValue; depth: number }[] = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) break;
    nodes += 1;
    if (nodes > OPENAPI_MAX_NODES || item.depth > MAX_NESTING) return null;
    const { value, depth } = item;
    if (Array.isArray(value)) {
      for (const child of value as readonly JsonValue[])
        stack.push({ value: child, depth: depth + 1 });
    } else if (isJsonObject(value)) {
      const ref = value['$ref'];
      if (typeof ref === 'string' && !isInternalRef(ref)) externalRefs.add(ref);
      for (const child of Object.values(value)) stack.push({ value: child, depth: depth + 1 });
    }
  }
  return { externalRefs: [...externalRefs].slice(0, MAX_EXTERNAL_REFS_LISTED) };
}

function scalar(value: JsonValue | undefined): OpenApiScalar | null {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

/** The first example or default value of a parameter, in the order of SPEC §9.4. */
function parameterValue(root: JsonObject, parameter: JsonObject): OpenApiScalar | null {
  const direct = scalar(parameter['example']);
  if (direct !== null) return direct;
  const examples = parameter['examples'];
  if (isJsonObject(examples)) {
    for (const entry of Object.values(examples)) {
      const resolved = followRef(root, entry);
      if (resolved.ok && isJsonObject(resolved.value)) {
        const value = scalar(resolved.value['value']);
        if (value !== null) return value;
      }
    }
  }
  const schemaRef = parameter['schema'];
  if (schemaRef !== undefined) {
    const schema = followRef(root, schemaRef);
    if (schema.ok && isJsonObject(schema.value)) {
      const fromExample = scalar(schema.value['example']);
      if (fromExample !== null) return fromExample;
      const examplesList = schema.value['examples'];
      if (Array.isArray(examplesList)) {
        const first = scalar((examplesList as readonly JsonValue[])[0]);
        if (first !== null) return first;
      }
      const fromDefault = scalar(schema.value['default']);
      if (fromDefault !== null) return fromDefault;
    }
  }
  const swaggerExample = scalar(parameter['x-example']);
  if (swaggerExample !== null) return swaggerExample;
  return scalar(parameter['default']);
}

type ParameterList = { ok: true; list: OpenApiParameter[] } | { ok: false; issue: string };

function readParameters(root: JsonObject, raw: JsonValue | undefined): ParameterList {
  if (raw === undefined) return { ok: true, list: [] };
  if (!Array.isArray(raw)) return { ok: false, issue: 'parameters is not a list' };
  const list: OpenApiParameter[] = [];
  for (const entry of raw as readonly JsonValue[]) {
    const resolved = followRef(root, entry);
    if (!resolved.ok) return { ok: false, issue: resolved.message };
    const parameter = resolved.value;
    if (!isJsonObject(parameter)) return { ok: false, issue: 'parameter is not an object' };
    const name = parameter['name'];
    const location = parameter['in'];
    if (typeof name !== 'string' || typeof location !== 'string') {
      return { ok: false, issue: 'parameter without name or location' };
    }
    if (!PARAMETER_LOCATIONS.has(location)) {
      return { ok: false, issue: `unknown parameter location ${location}` };
    }
    list.push({
      name,
      in: location as OpenApiParameterLocation,
      required: location === 'path' || parameter['required'] === true,
      value: parameterValue(root, parameter),
    });
  }
  return { ok: true, list };
}

/** Operation parameters override path-level ones with the same name and location. */
function mergeParameters(
  pathLevel: readonly OpenApiParameter[],
  operationLevel: readonly OpenApiParameter[],
): OpenApiParameter[] {
  const merged = new Map<string, OpenApiParameter>();
  for (const parameter of [...pathLevel, ...operationLevel]) {
    merged.set(`${parameter.in}\u0000${parameter.name}`, parameter);
  }
  return [...merged.values()];
}

type OperationList =
  | { ok: true; operations: OpenApiOperation[] }
  | { ok: false; code: OpenApiParseErrorCode; message: string };

function collectOperations(root: JsonObject): OperationList {
  const paths = root['paths'];
  if (paths === undefined) return { ok: true, operations: [] };
  if (!isJsonObject(paths)) {
    return { ok: false, code: 'not_openapi', message: '`paths` is not an object' };
  }
  const operations: OpenApiOperation[] = [];
  for (const [path, rawItem] of Object.entries(paths)) {
    if (!path.startsWith('/')) continue;
    const item = followRef(root, rawItem);
    if (!item.ok || !isJsonObject(item.value)) continue;
    const pathItem = item.value;
    const pathParameters = readParameters(root, pathItem['parameters']);
    for (const method of OPENAPI_METHODS) {
      const operation = pathItem[method];
      if (!isJsonObject(operation)) continue;
      if (operations.length >= OPENAPI_MAX_OPERATIONS) {
        return {
          ok: false,
          code: 'too_many_operations',
          message: `The document declares more than ${String(OPENAPI_MAX_OPERATIONS)} operations`,
        };
      }
      const own = readParameters(root, operation['parameters']);
      let parameters: OpenApiParameter[] | null = null;
      let parameterIssue: string | null = null;
      if (!pathParameters.ok) parameterIssue = pathParameters.issue;
      else if (!own.ok) parameterIssue = own.issue;
      else parameters = mergeParameters(pathParameters.list, own.list);
      const responses = operation['responses'];
      const operationId = operation['operationId'];
      operations.push({
        method,
        path,
        operationId: typeof operationId === 'string' ? operationId : null,
        pointer: toPointer(['paths', path, method]),
        parameters,
        parameterIssue,
        responses: isJsonObject(responses) ? responses : {},
      });
    }
  }
  return { ok: true, operations };
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

/** Runs swagger-parser on in-memory text or a parsed object, with every resolver disabled. */
async function swaggerParse(input: string | JsonObject): Promise<unknown> {
  const options: SwaggerParser.Options = {
    resolve: {
      external: false,
      file: false,
      http: false,
      ...(typeof input === 'string'
        ? {
            memory: {
              order: 1,
              canRead: (file: { url: string }) => file.url === MEMORY_URL,
              read: () => input,
            },
          }
        : {}),
    },
    dereference: { circular: 'ignore' },
  };
  if (typeof input === 'string') return SwaggerParser.parse(MEMORY_URL, options);
  // swagger-parser accepts the object and checks the version fields itself.
  return SwaggerParser.parse(
    input as unknown as Parameters<typeof SwaggerParser.parse>[0],
    options,
  );
}

/**
 * Parses an OpenAPI 3.x or Swagger 2.0 document (JSON or YAML) from untrusted text without
 * resolving external references.
 */
async function parseDocument(text: string): Promise<OpenApiParseResult> {
  let parsed: unknown;
  try {
    if (looksLikeJson(text)) {
      const value: unknown = JSON.parse(text);
      if (!isJsonObject(value)) {
        return { ok: false, code: 'not_openapi', message: 'The document is not an object' };
      }
      if (walkBounded(value) === null) {
        return { ok: false, code: 'too_complex', message: 'The document is too deeply nested' };
      }
      parsed = await swaggerParse(value);
    } else {
      parsed = await swaggerParse(text);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = /unsupported|not a valid|is not a valid openapi|swagger/i.test(message)
      ? 'not_openapi'
      : 'invalid_syntax';
    return { ok: false, code, message: message.slice(0, 300) };
  }

  if (!isJsonObject(parsed)) {
    return { ok: false, code: 'not_openapi', message: 'The document is not an object' };
  }
  const root = parsed;
  const summary = walkBounded(root);
  if (summary === null) {
    return {
      ok: false,
      code: 'too_complex',
      message: 'The document expands beyond the node budget',
    };
  }

  let flavor: OpenApiFlavor;
  let version: string;
  const openapi = root['openapi'];
  const swagger = root['swagger'];
  if (typeof openapi === 'string' && openapi.startsWith('3.')) {
    flavor = 'openapi3';
    version = openapi;
  } else if (swagger === '2.0') {
    flavor = 'swagger2';
    version = swagger;
  } else {
    return { ok: false, code: 'not_openapi', message: 'Unsupported or missing OpenAPI version' };
  }

  const operations = collectOperations(root);
  if (!operations.ok) return { ok: false, code: operations.code, message: operations.message };

  return {
    ok: true,
    document: {
      flavor,
      version,
      root,
      operations: operations.operations,
      externalRefs: summary.externalRefs,
      serversIgnored:
        root['servers'] !== undefined ||
        root['host'] !== undefined ||
        root['basePath'] !== undefined,
    },
  };
}

const text: unknown = workerData;
if (parentPort === null || typeof text !== 'string') {
  throw new Error('The OpenAPI parser must run in a worker with document text');
}
parentPort.postMessage(await parseDocument(text));
