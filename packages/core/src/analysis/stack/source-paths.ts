import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { destinationOrigin } from '../../network/origin-set.js';
import { isPolicyViolation } from '../../policy/errors.js';
import type { PathPolicy } from '../../policy/path-policy.js';

// Turning source-map `sources` entries and stack frame paths into workspace-relative files
// (SPEC §8.3). Every candidate goes through PathPolicy; anything outside the workspace, missing,
// or inside a dependency folder is dropped.

/** A directory (absolute, or relative to the workspace root) served at the root of `origin`. */
export interface WebRoot {
  readonly origin: string;
  readonly directory: string;
}

/** Where a map came from; relative sources resolve against it. */
export type MapContext =
  | { readonly kind: 'url'; readonly url: string; readonly webRoots: readonly WebRoot[] }
  | { readonly kind: 'file'; readonly path: string };

export type WorkspacePathResult =
  | { readonly ok: true; readonly file: string }
  | { readonly ok: false; readonly reason: 'outside_workspace' | 'not_found' | 'dependency' };

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const DRIVE = /^[a-z]:[\\/]/i;

function isFilesystemAbsolute(value: string): boolean {
  return (
    DRIVE.test(value) ||
    value.startsWith('\\\\') ||
    (value.startsWith('/') && !value.startsWith('//'))
  );
}

function joinSourceRoot(source: string, sourceRoot: string): string {
  if (sourceRoot === '' || SCHEME.test(source) || isFilesystemAbsolute(source)) return source;
  return sourceRoot.endsWith('/') ? `${sourceRoot}${source}` : `${sourceRoot}/${source}`;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `/@fs/C:/x` (Vite's file-system prefix) → `C:/x`; `/@fs/home/x` → `/home/x`. */
function viteFsPath(pathname: string): string | null {
  if (!pathname.startsWith('/@fs/')) return null;
  const rest = pathname.slice('/@fs'.length);
  return DRIVE.test(rest.slice(1)) ? rest.slice(1) : rest;
}

function urlCandidates(resolved: URL, webRoots: readonly WebRoot[]): string[] {
  const pathname = safeDecode(resolved.pathname);
  const fsPath = viteFsPath(pathname);
  if (fsPath !== null) return [fsPath];
  const origin = destinationOrigin(resolved);
  const relative = pathname.replace(/^\/+/, '');
  const candidates = webRoots
    .filter((root) => destinationOrigin(root.origin) === origin)
    .map((root) => path.join(root.directory, relative));
  return candidates;
}

/** Filesystem candidates (absolute or workspace-relative) for one `sources` entry, best first. */
export function sourceCandidates(
  source: string,
  sourceRoot: string,
  context: MapContext,
): string[] {
  const joined = joinSourceRoot(source, sourceRoot);
  const scheme = SCHEME.exec(joined)?.[1]?.toLowerCase();
  const candidates: string[] = [];

  if (scheme === 'file') {
    try {
      candidates.push(fileURLToPath(joined));
    } catch {
      // Not a usable file URL.
    }
    return candidates;
  }
  if (DRIVE.test(joined) || joined.startsWith('\\\\')) return [joined];
  if (scheme !== undefined && scheme !== 'http' && scheme !== 'https') {
    // Bundler namespaces such as `webpack://app/./src/x.ts`: keep the path after the authority.
    const rest = joined.slice(scheme.length + 1).replace(/^\/\/[^/]*/, '');
    const relative = safeDecode(rest).replace(/^[./]+(?=[^./])/, '');
    if (context.kind === 'url') {
      for (const root of context.webRoots) candidates.push(path.join(root.directory, relative));
    }
    candidates.push(relative);
    return candidates;
  }

  if (context.kind === 'file') {
    if (scheme !== undefined) return [];
    if (isFilesystemAbsolute(joined)) return [joined];
    return [path.resolve(path.dirname(context.path), safeDecode(joined))];
  }

  // A served map. A relative source is first resolved from the map's own place in each served
  // directory: URL resolution would clamp `../../src/x.ts` at the URL root.
  if (scheme === undefined && !joined.startsWith('/') && URL.canParse(context.url)) {
    const mapUrl = new URL(context.url);
    const mapOrigin = destinationOrigin(mapUrl);
    const directory = path.posix.dirname(safeDecode(mapUrl.pathname)).replace(/^\/+/, '');
    for (const root of context.webRoots) {
      if (destinationOrigin(root.origin) !== mapOrigin) continue;
      candidates.push(path.join(root.directory, directory, safeDecode(joined)));
    }
  }
  // Then like a URL, with the URL path placed onto the served directories.
  if (URL.canParse(joined, context.url)) {
    const resolved = new URL(joined, context.url);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      candidates.push(...urlCandidates(resolved, context.webRoots));
    }
  }
  // Dev servers may also emit absolute filesystem paths.
  if (scheme === undefined && isFilesystemAbsolute(joined)) candidates.push(joined);
  return candidates;
}

function hasDependencySegment(relative: string): boolean {
  return relative.split('/').includes('node_modules');
}

/** Resolves one candidate through PathPolicy to a workspace-relative path. */
export async function toWorkspacePath(
  policy: PathPolicy,
  candidate: string,
): Promise<WorkspacePathResult> {
  let canonical: string;
  try {
    canonical = await policy.resolve(candidate);
  } catch (error) {
    if (isPolicyViolation(error, 'outside_workspace'))
      return { ok: false, reason: 'outside_workspace' };
    return { ok: false, reason: 'not_found' };
  }
  const relative = policy.relative(canonical);
  if (relative === '' || hasDependencySegment(relative)) return { ok: false, reason: 'dependency' };
  return { ok: true, file: relative };
}

/** Tries candidates in order; the first inside the workspace wins. */
export async function firstWorkspacePath(
  policy: PathPolicy,
  candidates: readonly string[],
): Promise<WorkspacePathResult> {
  let failure: WorkspacePathResult = { ok: false, reason: 'not_found' };
  for (const candidate of candidates) {
    const result = await toWorkspacePath(policy, candidate);
    if (result.ok) return result;
    // Report the most specific refusal: outside the workspace beats a dependency beats missing.
    if (
      result.reason === 'outside_workspace' ||
      (result.reason === 'dependency' && failure.reason === 'not_found')
    ) {
      failure = result;
    }
  }
  return failure;
}
