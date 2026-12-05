import { normaliseOrigin, type OriginSet } from '../network/origin-set.js';
import { SafeHttpError, type SafeHttpClient } from '../network/safe-http-client.js';
import type { PathPolicy } from '../policy/path-policy.js';
import { OPENAPI_MAX_DOCUMENT_BYTES, OPENAPI_REQUEST_TIMEOUT_MS } from './limits.js';
import type { OpenApiSource } from './types.js';

// OpenApiLocator (SPEC §9.4). In the workspace it looks for `openapi.{json,yaml,yml}` and
// `swagger.{json,yaml}` through PathPolicy (a bounded walk that skips dependency and build
// folders). On a running service it probes the fixed well-known paths through SafeHttpClient,
// only on origins in the run's OriginSet. Fetching the document is allowed for attached services
// too: it builds the approval checklist; no operation is called here.

export const OPENAPI_WORKSPACE_FILE_NAMES = [
  'openapi.json',
  'openapi.yaml',
  'openapi.yml',
  'swagger.json',
  'swagger.yaml',
] as const;

export const OPENAPI_WELL_KNOWN_PATHS = [
  '/openapi.json',
  '/swagger.json',
  '/api-docs',
  '/v3/api-docs',
] as const;

const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'vendor',
]);
const MAX_WALK_DEPTH = 4;
const MAX_WALK_DIRECTORIES = 400;

export interface LocatedOpenApi {
  readonly source: OpenApiSource;
  readonly text: string;
}

export interface LocateFailure {
  readonly source: OpenApiSource;
  readonly reason: string;
}

export interface LocateResult {
  readonly documents: readonly LocatedOpenApi[];
  /** Candidates that were found but not usable (too large, unreadable, refused). */
  readonly failures: readonly LocateFailure[];
}

/** Workspace files named like an OpenAPI document, nearest to the root first. */
export async function findWorkspaceOpenApiFiles(
  paths: PathPolicy,
  signal?: AbortSignal,
): Promise<string[]> {
  const names = new Set<string>(OPENAPI_WORKSPACE_FILE_NAMES);
  const found: string[] = [];
  let queue: { dir: string; depth: number }[] = [{ dir: '', depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < MAX_WALK_DIRECTORIES) {
    const next: { dir: string; depth: number }[] = [];
    for (const { dir, depth } of queue) {
      if (visited >= MAX_WALK_DIRECTORIES) break;
      signal?.throwIfAborted();
      visited += 1;
      let entries;
      try {
        entries = await paths.readDir(dir === '' ? '.' : dir);
      } catch {
        signal?.throwIfAborted();
        continue;
      }
      signal?.throwIfAborted();
      const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of sorted) {
        const relative = dir === '' ? entry.name : `${dir}/${entry.name}`;
        if (entry.kind === 'file' && names.has(entry.name.toLowerCase())) {
          found.push(relative);
        } else if (
          entry.kind === 'directory' &&
          depth < MAX_WALK_DEPTH &&
          !entry.name.startsWith('.') &&
          !SKIPPED_DIRECTORIES.has(entry.name.toLowerCase())
        ) {
          next.push({ dir: relative, depth: depth + 1 });
        }
      }
    }
    queue = next;
  }
  return found;
}

/** Reads the workspace documents through PathPolicy, at most 5 MB each. */
export async function locateWorkspaceOpenApi(
  paths: PathPolicy,
  signal?: AbortSignal,
): Promise<LocateResult> {
  const documents: LocatedOpenApi[] = [];
  const failures: LocateFailure[] = [];
  const candidates = await findWorkspaceOpenApiFiles(paths, signal);
  signal?.throwIfAborted();
  for (const relativePath of candidates) {
    signal?.throwIfAborted();
    const source: OpenApiSource = { kind: 'workspace', relativePath };
    try {
      const bytes = await paths.readBytes(relativePath, { maxBytes: OPENAPI_MAX_DOCUMENT_BYTES });
      signal?.throwIfAborted();
      documents.push({ source, text: bytes.toString('utf8') });
    } catch (error) {
      signal?.throwIfAborted();
      failures.push({ source, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { documents, failures };
}

function looksLikeOpenApi(text: string): boolean {
  return /["']?(openapi|swagger)["']?\s*:/.test(text.slice(0, 4096));
}

export interface LocateServiceOptions {
  readonly client: SafeHttpClient;
  readonly originSet: OriginSet;
  /** The service origin to probe. */
  readonly origin: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * Probes the well-known paths of one service origin and returns the first document found. An
 * origin outside the OriginSet is not contacted at all.
 */
export async function locateServiceOpenApi(options: LocateServiceOptions): Promise<LocateResult> {
  const origin = normaliseOrigin(options.origin);
  if (!options.originSet.has(origin)) {
    return {
      documents: [],
      failures: [
        { source: { kind: 'service', origin, path: '' }, reason: 'Origin is not in the OriginSet' },
      ],
    };
  }
  const failures: LocateFailure[] = [];
  for (const path of OPENAPI_WELL_KNOWN_PATHS) {
    if (options.signal?.aborted === true) break;
    const source: OpenApiSource = { kind: 'service', origin, path };
    try {
      const timeoutMs = options.timeoutMs ?? OPENAPI_REQUEST_TIMEOUT_MS;
      const response = await options.client.stream({
        url: `${origin}${path}`,
        headers: { accept: 'application/json, application/yaml;q=0.9, */*;q=0.1' },
        maxResponseBytes: OPENAPI_MAX_DOCUMENT_BYTES,
        deadlineMs: timeoutMs,
        idleTimeoutMs: timeoutMs,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      if (response.status !== 200) {
        response.cancel();
        continue;
      }
      // Read through the cap so a response with another chunk after the limit is rejected.
      const text = await response.text(OPENAPI_MAX_DOCUMENT_BYTES + 1);
      if (!looksLikeOpenApi(text)) continue;
      return { documents: [{ source, text }], failures };
    } catch (error) {
      if (error instanceof SafeHttpError && error.code === 'aborted') break;
      failures.push({ source, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { documents: [], failures };
}

export interface LocateOpenApiOptions {
  /** Workspace access; omitted when there is no project folder. */
  readonly paths?: PathPolicy;
  readonly client: SafeHttpClient;
  readonly originSet: OriginSet;
  /** Service origins to probe (for example the API service and the entry origin). */
  readonly serviceOrigins: readonly string[];
  readonly signal?: AbortSignal;
}

/** OpenApiLocator: service documents first (one per origin), then workspace documents. */
export async function locateOpenApi(options: LocateOpenApiOptions): Promise<LocateResult> {
  options.signal?.throwIfAborted();
  const documents: LocatedOpenApi[] = [];
  const failures: LocateFailure[] = [];
  const seen = new Set<string>();
  for (const candidate of options.serviceOrigins) {
    let origin: string;
    try {
      origin = normaliseOrigin(candidate);
    } catch {
      continue;
    }
    if (seen.has(origin)) continue;
    seen.add(origin);
    const result = await locateServiceOpenApi({
      client: options.client,
      originSet: options.originSet,
      origin,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    options.signal?.throwIfAborted();
    documents.push(...result.documents);
    failures.push(...result.failures);
  }
  if (options.paths !== undefined) {
    const workspace = await locateWorkspaceOpenApi(options.paths, options.signal);
    options.signal?.throwIfAborted();
    documents.push(...workspace.documents);
    failures.push(...workspace.failures);
  }
  return { documents, failures };
}
