// Package-manager executable resolution (SPEC §4.4, §4.5).
//
// Verdict walks PATH itself and never passes a bare name to spawn. Entries that are relative, the
// current directory, or inside the workspace root (including any node_modules/.bin) are skipped;
// on Windows only `.exe` and `.cmd` from PATHEXT are considered. The chosen file is canonicalised
// with realpath and skipped if it lands inside the workspace. Where the manager ships a real
// executable or a JavaScript entry point, that is spawned directly (through an absolute `node`);
// only a bare `.cmd` shim goes through cmd.exe.

import { constants } from 'node:fs';
import { access, open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { PolicyViolationError } from './errors.js';
import { isInsideRoot, realpathNative } from './path-policy.js';

export type PackageManagerName = 'npm' | 'pnpm' | 'yarn' | 'bun';

export const PACKAGE_MANAGERS: readonly PackageManagerName[] = ['npm', 'pnpm', 'yarn', 'bun'];

export interface ExecutableSearchOptions {
  /** Canonical workspace root; nothing inside it is ever chosen. */
  readonly workspaceRoot: string;
  /** Environment to read PATH and PATHEXT from. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Default `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Directory treated as "current"; skipped on PATH. Default `process.cwd()`. */
  readonly cwd?: string;
}

/** How a resolved package manager is started. */
export type ResolvedPackageManager =
  | {
      readonly kind: 'executable';
      readonly pm: PackageManagerName;
      /** Canonical path of the file found on PATH. */
      readonly shimPath: string;
      readonly executable: string;
    }
  | {
      readonly kind: 'node-entry';
      readonly pm: PackageManagerName;
      readonly shimPath: string;
      /** Canonical absolute path of `node`. */
      readonly node: string;
      /** Canonical absolute path of the manager's JavaScript entry point. */
      readonly entry: string;
    }
  | {
      readonly kind: 'cmd-shim';
      readonly pm: PackageManagerName;
      readonly shimPath: string;
    };

/** A PATH candidate that was not used, with the reason (shown in diagnostics and tests). */
export interface SkippedCandidate {
  readonly path: string;
  readonly reason: 'relative' | 'current-directory' | 'inside-workspace' | 'missing';
}

export interface ExecutableMatch {
  /** Canonical path of the chosen file. */
  readonly path: string;
  readonly skipped: readonly SkippedCandidate[];
}

/** JavaScript entry points shipped next to a manager's shim, relative to the shim's directory. */
const KNOWN_ENTRIES: Record<PackageManagerName, readonly string[]> = {
  npm: ['node_modules/npm/bin/npm-cli.js', 'node_modules/corepack/dist/npm.js'],
  pnpm: ['node_modules/pnpm/bin/pnpm.cjs', 'node_modules/corepack/dist/pnpm.js'],
  yarn: ['node_modules/yarn/bin/yarn.js', 'node_modules/corepack/dist/yarn.js'],
  bun: [],
};

/** Executables shipped next to a manager's shim (npm-installed bun ships a real binary). */
const KNOWN_BINARIES: Record<PackageManagerName, readonly string[]> = {
  npm: [],
  pnpm: [],
  yarn: [],
  bun: ['node_modules/bun/bin/bun.exe'],
};

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

function candidateNames(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [name];
  const pathext = envValue(env, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD';
  const extensions = pathext
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext === '.exe' || ext === '.cmd');
  return [...new Set(extensions)].map((ext) => name + ext);
}

async function canonicalOrUndefined(input: string): Promise<string | undefined> {
  try {
    return await realpathNative(input);
  } catch {
    return undefined;
  }
}

async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function isExecutableFile(file: string, platform: NodeJS.Platform): Promise<boolean> {
  if (!(await isRegularFile(file))) return false;
  if (platform === 'win32') return true;
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function unquote(entry: string): string {
  const trimmed = entry.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed;
}

/**
 * Walks PATH for `name` and returns the first file that is outside the workspace, both before and
 * after canonicalisation.
 */
export async function findExecutableOnPath(
  name: string,
  options: ExecutableSearchOptions,
): Promise<ExecutableMatch | undefined> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const delimiter = platform === 'win32' ? ';' : ':';
  const cwd = await canonicalOrUndefined(options.cwd ?? process.cwd());
  const root = options.workspaceRoot;
  const skipped: SkippedCandidate[] = [];

  const entries = (envValue(env, 'PATH', platform) ?? '').split(delimiter).map(unquote);
  for (const entry of entries) {
    if (entry.length === 0) continue;
    if (entry === '.' || !pathApi.isAbsolute(entry)) {
      skipped.push({ path: entry, reason: 'relative' });
      continue;
    }
    const directory = await canonicalOrUndefined(entry);
    if (directory === undefined) continue;
    if (isInsideRoot(root, directory) || lexicallyInside(root, entry, platform)) {
      skipped.push({ path: entry, reason: 'inside-workspace' });
      continue;
    }
    if (cwd !== undefined && directory === cwd) {
      skipped.push({ path: entry, reason: 'current-directory' });
      continue;
    }
    for (const fileName of candidateNames(name, env, platform)) {
      const candidate = path.join(directory, fileName);
      if (!(await isExecutableFile(candidate, platform))) continue;
      const canonical = await canonicalOrUndefined(candidate);
      if (canonical === undefined) continue;
      if (isInsideRoot(root, canonical)) {
        skipped.push({ path: candidate, reason: 'inside-workspace' });
        continue;
      }
      return { path: canonical, skipped };
    }
  }
  return undefined;
}

/** Lexical containment check on the raw PATH entry, case-insensitive on Windows. */
function lexicallyInside(root: string, entry: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalised = pathApi.resolve(entry);
  if (platform === 'win32') {
    return isInsideRootWith(root.toLowerCase(), normalised.toLowerCase(), '\\');
  }
  return isInsideRootWith(root, normalised, '/');
}

function isInsideRootWith(root: string, candidate: string, sep: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Resolves `node` the same way as a package manager; falls back to the engine's own node. */
export async function resolveNodeExecutable(options: ExecutableSearchOptions): Promise<string> {
  const match = await findExecutableOnPath('node', options);
  if (match !== undefined) return match.path;
  const own = await canonicalOrUndefined(process.execPath);
  if (own !== undefined && !isInsideRoot(options.workspaceRoot, own)) return own;
  throw new PolicyViolationError(
    'package_manager_not_found',
    'no node executable outside the workspace was found on PATH',
  );
}

async function firstLine(file: string): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(256);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/, 1)[0] ?? '';
  } finally {
    await handle.close();
  }
}

function isJavaScriptFile(file: string): boolean {
  return /\.(?:c|m)?js$/i.test(file);
}

/** Entry points referenced as `%~dp0\…` / `%dp0%\…` in an npm-style `.cmd` shim. */
async function entriesFromShim(shimPath: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(shimPath, 'utf8');
  } catch {
    return [];
  }
  const found: string[] = [];
  const pattern = /"(?:%~dp0|%dp0%)\\?([^"%]+\.(?:c|m)?js)"/gi;
  for (const match of text.matchAll(pattern)) {
    const relative = match[1];
    if (relative !== undefined) found.push(relative.replaceAll('\\', '/'));
  }
  return found;
}

async function outsideFile(
  candidate: string,
  workspaceRoot: string,
): Promise<string | undefined> {
  if (!(await isRegularFile(candidate))) return undefined;
  const canonical = await canonicalOrUndefined(candidate);
  if (canonical === undefined || isInsideRoot(workspaceRoot, canonical)) return undefined;
  return canonical;
}

/**
 * Resolves a package manager to an absolute launcher outside the workspace (SPEC §4.4, §4.5).
 * Throws `package_manager_not_found` if none is found.
 */
export async function resolvePackageManager(
  pm: PackageManagerName,
  options: ExecutableSearchOptions,
): Promise<ResolvedPackageManager> {
  const platform = options.platform ?? process.platform;
  const match = await findExecutableOnPath(pm, options);
  if (match === undefined) {
    throw new PolicyViolationError(
      'package_manager_not_found',
      `${pm} was not found on PATH outside the workspace`,
    );
  }
  const shimPath = match.path;
  const root = options.workspaceRoot;

  if (platform === 'win32') {
    if (/\.exe$/i.test(shimPath)) return { kind: 'executable', pm, shimPath, executable: shimPath };
    const directory = path.dirname(shimPath);
    for (const relative of KNOWN_BINARIES[pm]) {
      const binary = await outsideFile(path.join(directory, relative), root);
      if (binary !== undefined) return { kind: 'executable', pm, shimPath, executable: binary };
    }
    const entryCandidates = [...KNOWN_ENTRIES[pm], ...(await entriesFromShim(shimPath))];
    for (const relative of entryCandidates) {
      const entry = await outsideFile(path.join(directory, relative), root);
      if (entry === undefined) continue;
      const besideShim = await outsideFile(path.join(directory, 'node.exe'), root);
      const node = besideShim ?? (await resolveNodeExecutable(options));
      return { kind: 'node-entry', pm, shimPath, node, entry };
    }
    return { kind: 'cmd-shim', pm, shimPath };
  }

  // POSIX: npm and pnpm are usually links to a JavaScript file with a `node` shebang. Run it with
  // an absolute node so `#!/usr/bin/env node` cannot pick a project-local node from PATH.
  const line = await firstLine(shimPath);
  if (isJavaScriptFile(shimPath) || (line.startsWith('#!') && /\bnode\b/.test(line))) {
    const node = await resolveNodeExecutable(options);
    return { kind: 'node-entry', pm, shimPath, node, entry: shimPath };
  }
  return { kind: 'executable', pm, shimPath, executable: shimPath };
}
