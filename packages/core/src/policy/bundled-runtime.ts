// The Node runtime shipped with the desktop app (ADR-0005, Packaging).
//
// The packaged engine runs as `<bundled node> <resources>/engine/dist/main.js`. That runtime is
// Verdict's own: it must never stand in for the host's Node, neither when host tools are listed
// nor when a package manager needs an interpreter for a managed launch (SPEC §1.2). The CLI
// records it once at start-up; everything else asks `bundledRuntime()`.

import path from 'node:path';

/** The last path segments of the packaged engine's entry point. */
const PACKAGED_ENTRY = ['engine', 'dist'] as const;

let current: string | undefined;

/**
 * The runtime executing `entry` when `entry` is the packaged engine
 * (`…/engine/dist/<file>.js`), else `undefined`. A workspace build runs from
 * `packages/cli/dist`, so it is never taken for a packaged install.
 */
export function detectBundledRuntime(
  entry: string | undefined,
  execPath: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (entry === undefined || entry === '') return undefined;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(entry) || !pathApi.isAbsolute(execPath)) return undefined;
  const parts = pathApi.normalize(entry).split(pathApi.sep);
  const folders = parts.slice(-3, -1);
  const fold = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value);
  const packaged =
    folders.length === PACKAGED_ENTRY.length &&
    folders.every((folder, index) => fold(folder) === PACKAGED_ENTRY[index]) &&
    /\.(?:c|m)?js$/i.test(parts.at(-1) ?? '');
  return packaged ? pathApi.normalize(execPath) : undefined;
}

/** Records the bundled runtime (or clears it with `undefined`). */
export function setBundledRuntime(executable: string | undefined): void {
  current = executable;
}

/** The bundled runtime's executable, when the engine runs from a packaged install. */
export function bundledRuntime(): string | undefined {
  return current;
}

/** The folder holding the bundled runtime: never searched for host tools. */
export function bundledRuntimeDir(): string | undefined {
  return current === undefined ? undefined : path.dirname(current);
}
