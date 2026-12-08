// The Node runtime shipped with the desktop app (ADR-0005, Packaging).
//
// The packaged engine runs as `<bundled node> <resources>/engine/dist/main.js`. That runtime is
// Verdict's own: it must never stand in for the host's Node, neither when host tools are listed
// nor when a package manager needs an interpreter for a managed launch (SPEC §1.2). The CLI
// records it once at start-up; everything else asks `bundledRuntime()`.

import { realpathSync } from 'node:fs';
import path from 'node:path';

/** The last path segments of the packaged engine's entry point. */
const PACKAGED_ENTRY = ['engine', 'dist'] as const;

let current: string | undefined;

/** The bundled Node's file name: `node`, or Tauri's `node-<target triple>`, with `.exe`. */
const BUNDLED_NODE_NAME = /^node(?:-[A-Za-z0-9_.-]+)?(?:\.exe)?$/i;

/**
 * The OS's canonical spelling of `file` (`realpath(3)` / `GetFinalPathNameByHandleW`): resolves
 * links and expands Windows 8.3 short names, so lexical comparisons with other canonical paths
 * hold. A path that cannot be resolved is kept as given.
 */
function canonical(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    return file;
  }
}

/**
 * The runtime executing `entry` when `entry` is the packaged engine
 * (`<root>/engine/dist/<file>.js`) and `execPath` is the Node shipped in the same install:
 * `<root>/node[.exe]` (Windows), `<app>/Contents/MacOS/node` for `<app>/Contents/Resources`
 * (macOS), or `<prefix>/bin/node` for `<prefix>/lib/<name>` (Linux packages), else
 * `undefined`. A workspace build runs from `packages/cli/dist`, and the host's Node running the
 * packaged entry (an MCP client configuration) is not in the install, so neither is taken for a
 * packaged install.
 */
export function detectBundledRuntime(
  givenEntry: string | undefined,
  givenExecPath: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (givenEntry === undefined || givenEntry === '') return undefined;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(givenEntry) || !pathApi.isAbsolute(givenExecPath)) return undefined;
  // On this machine both are spelled canonically before the folders are compared, so an 8.3
  // short name or a link in one of them cannot hide that they share the install.
  const host = platform === process.platform;
  const entry = host ? canonical(givenEntry) : givenEntry;
  const execPath = host ? canonical(givenExecPath) : givenExecPath;
  const parts = pathApi.normalize(entry).split(pathApi.sep);
  const folders = parts.slice(-3, -1);
  const fold = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value);
  const packaged =
    folders.length === PACKAGED_ENTRY.length &&
    folders.every((folder, index) => fold(folder) === PACKAGED_ENTRY[index]) &&
    /\.(?:c|m)?js$/i.test(parts.at(-1) ?? '');
  if (!packaged) return undefined;

  const node = pathApi.normalize(execPath);
  if (!BUNDLED_NODE_NAME.test(pathApi.basename(node))) return undefined;
  const root = pathApi.dirname(pathApi.dirname(pathApi.dirname(pathApi.normalize(entry))));
  const parent = pathApi.dirname(root);
  const nodeDir = fold(pathApi.dirname(node));
  const installDirs = [root];
  if (pathApi.basename(root) === 'Resources') installDirs.push(pathApi.join(parent, 'MacOS'));
  if (pathApi.basename(parent) === 'lib') {
    installDirs.push(pathApi.join(pathApi.dirname(parent), 'bin'));
  }
  return installDirs.some((dir) => fold(dir) === nodeDir) ? node : undefined;
}

/**
 * Records the bundled runtime (or clears it with `undefined`), canonicalised: the folder is
 * compared with canonical PATH entries, and `process.execPath` may be spelled with 8.3 names.
 */
export function setBundledRuntime(executable: string | undefined): void {
  current = executable === undefined ? undefined : canonical(executable);
}

/** The bundled runtime's executable, when the engine runs from a packaged install. */
export function bundledRuntime(): string | undefined {
  return current;
}

/** The folder holding the bundled runtime: never searched for host tools. */
export function bundledRuntimeDir(): string | undefined {
  return current === undefined ? undefined : path.dirname(current);
}
