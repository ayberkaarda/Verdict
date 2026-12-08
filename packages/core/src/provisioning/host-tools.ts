// Host prerequisites for managed launch (SPEC §1.1, §1.2): Node and the package managers, looked
// up on the user's PATH outside any project folder. Nothing is resolved from a workspace (its
// `node_modules/.bin` or a project-local shim), and nothing below a workspace is ever executed.

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { HostToolName, HostToolStatus } from '@verdict/shared';
import { assertSafeShimPath, systemCmdExe } from '../policy/command-line.js';

/** Node first, then each package manager (the order of `HostToolNameSchema`). */
export const HOST_TOOL_NAMES: readonly HostToolName[] = ['node', 'npm', 'pnpm', 'yarn', 'bun'];

const PACKAGE_MANAGERS: readonly HostToolName[] = ['npm', 'pnpm', 'yarn', 'bun'];

/** Windows executable extensions Verdict accepts from `PATHEXT` (no scripts hosts). */
const WINDOWS_EXTENSIONS = ['.COM', '.EXE', '.BAT', '.CMD'];

const VERSION_TIMEOUT_MS = 5_000;
const VERSION_PATTERN = /^\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.+-]+)?$/;

export type ReadToolVersion = (tool: HostToolName, executable: string) => Promise<string | null>;

export interface HostToolDiscoveryOptions {
  /** Supplies `PATH` and `PATHEXT`. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /**
   * Folders that are never searched: a PATH entry at or below one is skipped, and so is a found
   * executable whose real path lies below one (project folders, the app's bundled runtime).
   */
  readonly excludeRoots?: readonly string[];
  /** Reads a found tool's version; default runs its fixed `--version` command outside any project. */
  readonly readVersion?: ReadToolVersion;
  /** The private folder the default version command's working folder is created in. */
  readonly workRoot?: string;
}

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

function envValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function comparable(value: string, platform: NodeJS.Platform): string {
  const api = pathApi(platform);
  const normalised = api.normalize(value).replace(/[\\/]+$/, '');
  return platform === 'win32' ? normalised.toLowerCase() : normalised;
}

/** `child` is `root` or lies below it. */
function isAtOrBelow(child: string, root: string, platform: NodeJS.Platform): boolean {
  const api = pathApi(platform);
  const from = comparable(root, platform);
  const to = comparable(child, platform);
  if (from === '' || to === from) return to === from;
  const relative = api.relative(from, to);
  return relative !== '' && !relative.startsWith('..') && !api.isAbsolute(relative);
}

function hasNodeModulesSegment(entry: string, platform: NodeJS.Platform): boolean {
  return entry
    .split(/[\\/]+/)
    .some((segment) =>
      platform === 'win32' ? segment.toLowerCase() === 'node_modules' : segment === 'node_modules',
    );
}

/**
 * The PATH entries a host tool may come from: absolute, not inside a `node_modules` folder and
 * not at or below an excluded root. Relative entries (`.`, empty) would resolve against whatever
 * folder Verdict runs in, so they are dropped too.
 */
export function hostPathEntries(options: HostToolDiscoveryOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const api = pathApi(platform);
  const raw = envValue(env, 'PATH', platform) ?? '';
  const entries: string[] = [];
  for (const part of raw.split(platform === 'win32' ? ';' : ':')) {
    let entry = part.trim();
    if (platform === 'win32' && entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
      entry = entry.slice(1, -1);
    }
    if (entry === '' || !api.isAbsolute(entry)) continue;
    if (platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(entry)) continue;
    if (hasNodeModulesSegment(entry, platform)) continue;
    if ((options.excludeRoots ?? []).some((root) => isAtOrBelow(entry, root, platform))) continue;
    if (!entries.some((known) => comparable(known, platform) === comparable(entry, platform))) {
      entries.push(entry);
    }
  }
  return entries;
}

function candidateNames(
  tool: HostToolName,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  if (platform !== 'win32') return [tool];
  const configured = (envValue(env, 'PATHEXT', platform) ?? WINDOWS_EXTENSIONS.join(';'))
    .split(';')
    .map((extension) => extension.trim().toUpperCase())
    .filter((extension) => WINDOWS_EXTENSIONS.includes(extension));
  const extensions = configured.length === 0 ? WINDOWS_EXTENSIONS : configured;
  return [...new Set(extensions)].map((extension) => `${tool}${extension.toLowerCase()}`);
}

async function isExecutableFile(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    if (platform !== 'win32') await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The executable `tool` resolves to on the host PATH outside every excluded root, or `null`.
 * Only the file system is read; nothing is executed.
 */
export async function findHostTool(
  tool: HostToolName,
  options: HostToolDiscoveryOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const api = pathApi(platform);
  const roots = options.excludeRoots ?? [];
  for (const entry of hostPathEntries(options)) {
    for (const name of candidateNames(tool, env, platform)) {
      const candidate = api.join(entry, name);
      if (!(await isExecutableFile(candidate, platform))) continue;
      // A link from a host folder into a project is a project-local shim all the same.
      let real = candidate;
      try {
        real = await realpath(candidate);
      } catch {
        continue;
      }
      if (roots.some((root) => isAtOrBelow(real, root, platform))) continue;
      return candidate;
    }
  }
  return null;
}

/** The first line of a `--version` output, without a leading `v`, if it looks like a version. */
export function parseToolVersion(output: string): string | null {
  const line = output
    .split(/\r?\n/)
    .map((text) => text.trim())
    .find((text) => text !== '');
  if (line === undefined) return null;
  const version = line.replace(/^v/i, '');
  return version.length <= 64 && VERSION_PATTERN.test(version) ? version : null;
}

/** Package-manager and Node settings that could point a version command at other code. */
const REDIRECTING_ENV = [
  /^NODE_OPTIONS$/,
  /^NODE_PATH$/,
  /^NPM_CONFIG_/,
  /^YARN_/,
  /^COREPACK_/,
  /^PNPM_CONFIG_/,
  /^BUN_CONFIG_/,
  /^BUNFIG$/,
];

export interface VersionReaderOptions {
  /**
   * The only folders on the version command's `PATH` (after the tool's own folder): a shim that
   * resolves `node` by name finds it in a vetted folder or not at all. Default: none.
   */
  readonly pathEntries?: readonly string[];
  /** Where the private, empty working folder is created. Default: the OS temp folder. */
  readonly workRoot?: string;
}

/**
 * The environment of a version command: the vetted PATH only, no injected Node options or
 * package-manager configuration, and corepack shims must not fetch a package manager over the
 * network nor follow a project's `packageManager` field to answer `--version`.
 */
export function versionEnv(
  env: NodeJS.ProcessEnv,
  executable: string,
  platform: NodeJS.Platform,
  pathEntries: readonly string[],
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper === 'PATH' || upper === 'PATHEXT') continue;
    if (REDIRECTING_ENV.some((pattern) => pattern.test(upper))) continue;
    result[key] = value;
  }
  const api = pathApi(platform);
  const entries: string[] = [];
  for (const entry of [api.dirname(executable), ...pathEntries]) {
    if (!entries.some((known) => comparable(known, platform) === comparable(entry, platform))) {
      entries.push(entry);
    }
  }
  result['PATH'] = entries.join(platform === 'win32' ? ';' : ':');
  if (platform === 'win32') result['PATHEXT'] = WINDOWS_EXTENSIONS.join(';');
  result['COREPACK_ENABLE_NETWORK'] = '0';
  result['COREPACK_ENABLE_DOWNLOAD_PROMPT'] = '0';
  result['COREPACK_ENABLE_PROJECT_SPEC'] = '0';
  result['COREPACK_ENABLE_AUTO_PIN'] = '0';
  result['YARN_IGNORE_PATH'] = '1';
  return result;
}

/**
 * Runs `<executable> --version` in a private, freshly created empty folder (never a project or
 * a shared folder whose configuration could select other code, such as Yarn's `yarnPath`).
 * Windows `.cmd`/`.bat` shims run through `%SystemRoot%\System32\cmd.exe` with a checked,
 * quoted command line.
 */
export function defaultVersionReader(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  options: VersionReaderOptions = {},
): ReadToolVersion {
  return async (_tool, executable) => {
    let file = executable;
    let args = ['--version'];
    let verbatim = false;
    if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable)) {
      try {
        // `--version` is not a package-manager verb, so the line is built here by the same
        // rules: a checked shim path and one fixed token inside one outer pair of quotes.
        assertSafeShimPath(executable);
      } catch {
        return null;
      }
      args = ['/d', '/s', '/c', `""${executable}" --version"`];
      file = systemCmdExe(env);
      verbatim = true;
    }
    const workRoot = options.workRoot ?? tmpdir();
    await mkdir(workRoot, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(path.join(workRoot, 'verdict-tool-'));
    try {
      await chmod(cwd, 0o700);
      const output = await new Promise<string | null>((resolve) => {
        execFile(
          file,
          args,
          {
            cwd,
            env: versionEnv(env, executable, platform, options.pathEntries ?? []),
            timeout: VERSION_TIMEOUT_MS,
            maxBuffer: 64 * 1024,
            windowsHide: true,
            windowsVerbatimArguments: verbatim,
          },
          (error, stdout) => {
            resolve(error === null ? stdout : null);
          },
        );
      });
      return output === null ? null : parseToolVersion(output);
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

/** Each host tool, found (with its path and version) or missing, in `HOST_TOOL_NAMES` order. */
export async function detectHostTools(
  options: HostToolDiscoveryOptions = {},
): Promise<HostToolStatus[]> {
  const readVersion =
    options.readVersion ??
    defaultVersionReader(options.env ?? process.env, options.platform ?? process.platform, {
      pathEntries: hostPathEntries(options),
      ...(options.workRoot === undefined ? {} : { workRoot: options.workRoot }),
    });
  return Promise.all(
    HOST_TOOL_NAMES.map(async (name): Promise<HostToolStatus> => {
      const found = await findHostTool(name, options);
      if (found === null) return { name, found: false };
      const version = await readVersion(name, found).catch(() => null);
      return { name, found: true, path: found, version };
    }),
  );
}

/** Managed launch is possible: Node and at least one package manager were found (SPEC §1.2). */
export function managedLaunchPossible(tools: readonly HostToolStatus[]): boolean {
  const found = new Set(tools.filter((tool) => tool.found).map((tool) => tool.name));
  return found.has('node') && PACKAGE_MANAGERS.some((name) => found.has(name));
}
