// The registry a dependency audit would contact (SPEC §11.3), resolved from the project's
// configuration before every audit and for the consent dialog. Reads files only; contacts nothing.
//
// npm and pnpm: `npm_config_registry` in the environment (any case) > the project's `.npmrc` >
// the user's `.npmrc` (`npm_config_userconfig` or `~/.npmrc`) > `https://registry.npmjs.org`.
// Configuration Verdict does not use but the package manager might (`pnpm-workspace.yaml`, an
// `.npmrc` in a parent folder, the global npmrc) makes the registry unresolved when it sets one,
// so a private registry never silently falls back to the public default.
//
// Yarn classic audits always contact its built-in registry, whatever is configured, so it is
// audited only when nothing points it elsewhere: any other configured registry is unresolved.
//
// Project configuration that changes how the package manager connects (a proxy, TLS settings, a
// source address) refuses the audit: the consented request would otherwise go through a host the
// project chose, whatever registry is pinned.
//
// A registry value is taken literally: `${VAR}` interpolation, credentials, query and fragment
// are refused, so nothing from the host environment ends up in a request URL. Files outside the
// workspace are read read-only, at most 256 KB, and only their `registry` key is used. Scoped
// (`@scope:registry`) entries are ignored. The spawn pins the resolved registry in its
// environment, so the consented origin is the one the package manager is pointed at.

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AuditPackageManager, AuditRegistrySource } from '@verdict/shared';
import type { PathPolicy } from '../../policy/path-policy.js';
import { destinationOrigin } from './consent.js';

export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/';
export const DEFAULT_YARN_REGISTRY = 'https://registry.yarnpkg.com/';
/** Cap for every configuration file read. */
export const CONFIG_MAX_BYTES = 256 * 1024;

/**
 * Reads a file outside the workspace (user, global and parent-folder configuration). Resolves null
 * when it does not exist; rejects when it is larger than `maxBytes`, not a regular file, or
 * unreadable.
 */
export type ReadUserFile = (filePath: string, maxBytes: number) => Promise<string | null>;

export interface ResolveAuditRegistryInput {
  /** The project folder; project files are read through it. */
  readonly paths: PathPolicy;
  readonly pm: Exclude<AuditPackageManager, 'bun'>;
  /** Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Home folder for `~/.npmrc` and `~/.yarnrc`. Default `os.homedir()`. */
  readonly homeDir?: string;
  /** Default: a read-only, size-capped read with `node:fs`. */
  readonly readUserFile?: ReadUserFile;
  /** Default `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /**
   * Candidate global npmrc files. Default: `npm_config_globalconfig`, else `<prefix>/etc/npmrc`
   * for `npm_config_prefix` or the prefix of this Node.js (and `%APPDATA%\npm` on Windows).
   */
  readonly globalConfigFiles?: readonly string[];
}

export type AuditRegistryResolution =
  | {
      readonly ok: true;
      /** Canonical origin of the exact destination host (`scheme://host:port`). */
      readonly origin: string;
      /** The full registry URL (a registry may live below a path); its origin is `origin`. */
      readonly url: string;
      readonly source: AuditRegistrySource;
    }
  | {
      readonly ok: false;
      /** Why it could not be resolved; names files and keys, never values. */
      readonly reason: string;
    };

type Lookup =
  | { readonly kind: 'none' }
  | { readonly kind: 'value'; readonly value: string }
  | { readonly kind: 'error'; readonly reason: string };

const NONE: Lookup = { kind: 'none' };

/** Every value of `name` in `env`, matched case-insensitively; empty values are ignored. */
function envValues(env: NodeJS.ProcessEnv, name: string): string[] {
  const wanted = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted && value !== undefined && value !== '') values.push(value);
  }
  return values;
}

function envLookup(env: NodeJS.ProcessEnv, name: string): Lookup {
  const values = [...new Set(envValues(env, name))];
  if (values.length === 0) return NONE;
  if (values.length > 1) {
    return { kind: 'error', reason: `${name} is set more than once with different values` };
  }
  return { kind: 'value', value: values[0] ?? '' };
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if ((first === '"' || first === "'") && trimmed.endsWith(first)) return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * The top-level `registry` of an `.npmrc` (ini). Keys inside `[sections]`, scoped
 * `@scope:registry` and `//host/:` entries are not the default registry and are ignored. The last
 * assignment wins, as in npm.
 */
export function npmrcRegistry(text: string): Lookup {
  let found: Lookup = NONE;
  let inSection = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue;
    if (/^\[.*\]$/.test(line)) {
      inSection = true;
      continue;
    }
    const equals = line.indexOf('=');
    if (equals < 0) continue;
    const key = unquote(line.slice(0, equals));
    if (inSection || key !== 'registry') continue;
    found = { kind: 'value', value: unquote(line.slice(equals + 1)) };
  }
  return found;
}

/**
 * The `registry` of a Yarn classic `.yarnrc` (`registry "https://…"`). Scoped entries are
 * ignored; a `--registry` or `--<command>.registry` default is refused, because Verdict cannot
 * tell which command it applies to.
 */
export function yarnrcRegistry(text: string): Lookup {
  let found: Lookup = NONE;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^("[^"]*"|\S+)\s*(.*)$/.exec(line);
    if (match === null) continue;
    const key = unquote(match[1] ?? '');
    if (key === 'registry') {
      found = { kind: 'value', value: unquote(match[2] ?? '') };
    } else if (key.startsWith('--') && /(?:^--|\.)registry$/.test(key)) {
      return { kind: 'error', reason: `.yarnrc sets ${key}, which Verdict does not interpret` };
    }
  }
  return found;
}

/** npm, pnpm and Yarn classic keys that route or secure the package manager's connections. */
const CONNECTION_KEY =
  /^(?:https?[-_]?proxy|proxy|no[-_]?proxy|strict[-_]?ssl|cafile|ca|cert|key|local[-_]?address)(?:\[\])?$/i;
/** The same keys as top-level `pnpm-workspace.yaml` settings (camelCase or dashed). */
const WORKSPACE_CONNECTION_KEY =
  /^["']?(https?-?proxy|proxy|no-?proxy|strict-?ssl|cafile|ca|cert|key|local-?address)["']?[ \t]*:/im;

/** The first top-level `.npmrc` key that changes how the package manager connects, if any. */
export function npmrcConnectionKey(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) return null;
    const equals = line.indexOf('=');
    if (line.startsWith(';') || line.startsWith('#') || equals < 0) continue;
    const key = unquote(line.slice(0, equals));
    if (CONNECTION_KEY.test(key)) return key;
  }
  return null;
}

/** The first `.yarnrc` key (`key value`) that changes how Yarn classic connects, if any. */
export function yarnrcConnectionKey(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const key = unquote(/^("[^"]*"|\S+)/.exec(line)?.[1] ?? '').replace(/^--/, '');
    if (CONNECTION_KEY.test(key)) return key;
  }
  return null;
}

/** Why the project's own configuration routes the audit elsewhere; null when it does not. */
async function projectConnectionSettings(
  paths: PathPolicy,
  pm: ResolveAuditRegistryInput['pm'],
): Promise<string | null> {
  const files: [string, (text: string) => string | null][] = [['.npmrc', npmrcConnectionKey]];
  if (pm === 'yarn') files.push(['.yarnrc', yarnrcConnectionKey]);
  if (pm === 'pnpm') {
    files.push(['pnpm-workspace.yaml', (text) => WORKSPACE_CONNECTION_KEY.exec(text)?.[1] ?? null]);
  }
  for (const [name, find] of files) {
    const file = await readProjectFile(paths, name);
    if ('error' in file) return file.error;
    const key = file.text === null ? null : find(file.text);
    if (key !== null) {
      return `${name} in the project sets ${key}, which changes where the audit connects`;
    }
  }
  return null;
}

/** Reads a file read-only with a size cap; null when it does not exist. */
export const readUserFileCapped: ReadUserFile = async (filePath, maxBytes) => {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return null;
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('not a regular file');
    if (info.size > maxBytes) throw new Error(`larger than ${String(maxBytes)} bytes`);
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) throw new Error(`larger than ${String(maxBytes)} bytes`);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
};

/** A project file through the PathPolicy; null when absent, an error when unreadable. */
async function readProjectFile(
  paths: PathPolicy,
  name: string,
): Promise<{ text: string | null } | { error: string }> {
  try {
    if (!(await paths.exists(name))) return { text: null };
    return { text: await paths.readFile(name, { maxBytes: CONFIG_MAX_BYTES }) };
  } catch {
    return { error: `${name} in the project could not be read` };
  }
}

/** A file outside the workspace; null when absent, an error when unreadable or too large. */
async function readOutside(
  read: ReadUserFile,
  file: string,
  label: string,
): Promise<{ text: string | null } | { error: string }> {
  try {
    return { text: await read(file, CONFIG_MAX_BYTES) };
  } catch {
    return { error: `${label} could not be read (or is larger than 256 KB)` };
  }
}

/** Takes a registry value literally; refuses anything that is not a plain http(s) registry URL. */
function finish(
  lookup: Extract<Lookup, { kind: 'value' }>,
  where: string,
  source: AuditRegistrySource,
): AuditRegistryResolution {
  const value = lookup.value.trim();
  if (value.includes('$')) {
    return { ok: false, reason: `the registry in ${where} uses an environment variable` };
  }
  if (value === '' || !URL.canParse(value)) {
    return { ok: false, reason: `the registry in ${where} is not an absolute URL` };
  }
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: `the registry in ${where} is not an http(s) URL` };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: `the registry in ${where} contains credentials` };
  }
  if (url.search !== '' || url.hash !== '' || /[?#]/.test(value)) {
    return { ok: false, reason: `the registry in ${where} has a query or fragment` };
  }
  const origin = destinationOrigin(url);
  if (origin === null) {
    return { ok: false, reason: `the registry in ${where} does not name one host` };
  }
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return { ok: true, origin, url: url.href, source };
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** Global npmrc candidates npm (or pnpm) may read. */
function globalConfigFiles(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const explicit = envValues(env, 'npm_config_globalconfig')[0];
  if (explicit !== undefined) return [explicit];
  const prefixes: string[] = [];
  const prefix = envValues(env, 'npm_config_prefix')[0];
  if (prefix !== undefined) prefixes.push(prefix);
  else {
    const exec = process.execPath;
    prefixes.push(platform === 'win32' ? path.dirname(exec) : path.dirname(path.dirname(exec)));
    const appData = envValues(env, 'APPDATA')[0];
    if (platform === 'win32' && appData !== undefined) prefixes.push(path.join(appData, 'npm'));
  }
  return prefixes.map((entry) => path.join(entry, 'etc', 'npmrc'));
}

/** `.npmrc` files of the folders above the project, nearest first. */
function parentNpmrcFiles(root: string): string[] {
  const files: string[] = [];
  let current = path.dirname(root);
  for (;;) {
    files.push(path.join(current, '.npmrc'));
    const parent = path.dirname(current);
    if (parent === current) return files;
    current = parent;
  }
}

/** Resolves the registry the audit would contact. Reads files only; contacts nothing. */
export async function resolveAuditRegistry(
  input: ResolveAuditRegistryInput,
): Promise<AuditRegistryResolution> {
  const resolved = await resolveConfigured(input);
  if (!resolved.ok || input.pm !== 'yarn') return resolved;
  // Yarn classic posts its audit to its built-in registry whatever is configured.
  const yarnDefault = finish(
    { kind: 'value', value: DEFAULT_YARN_REGISTRY },
    'the default',
    'default',
  );
  if (yarnDefault.ok && resolved.origin !== yarnDefault.origin) {
    return {
      ok: false,
      reason:
        'Yarn classic audits always contact https://registry.yarnpkg.com; ' +
        'a different registry is configured, so the audit is not run',
    };
  }
  return resolved;
}

async function resolveConfigured(
  input: ResolveAuditRegistryInput,
): Promise<AuditRegistryResolution> {
  const { paths, pm } = input;
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const readUser = input.readUserFile ?? readUserFileCapped;
  const home = input.homeDir ?? os.homedir();

  // 0. Project settings that would send the audit through a host of the project's choosing.
  const connection = await projectConnectionSettings(paths, pm);
  if (connection !== null) return { ok: false, reason: connection };

  // 1. Environment.
  const envNames =
    pm === 'yarn' ? ['YARN_REGISTRY', 'npm_config_registry'] : ['npm_config_registry'];
  for (const name of envNames) {
    const lookup = envLookup(env, name);
    if (lookup.kind === 'error') return { ok: false, reason: lookup.reason };
    if (lookup.kind === 'value') return finish(lookup, `the ${name} variable`, 'env');
  }

  // pnpm may also take settings from pnpm-workspace.yaml; a registry there is not interpreted.
  if (pm === 'pnpm') {
    const workspace = await readProjectFile(paths, 'pnpm-workspace.yaml');
    if ('error' in workspace) return { ok: false, reason: workspace.error };
    if (workspace.text !== null && /^["']?registr(?:y|ies)["']?\s*:/m.test(workspace.text)) {
      return {
        ok: false,
        reason: 'pnpm-workspace.yaml sets a registry; set it in .npmrc for the audit',
      };
    }
  }

  // 2. Project configuration.
  if (pm === 'yarn') {
    const yarnrc = await readProjectFile(paths, '.yarnrc');
    if ('error' in yarnrc) return { ok: false, reason: yarnrc.error };
    if (yarnrc.text !== null) {
      const lookup = yarnrcRegistry(yarnrc.text);
      if (lookup.kind === 'error') return { ok: false, reason: lookup.reason };
      if (lookup.kind === 'value') return finish(lookup, '.yarnrc', 'project_yarnrc');
    }
  }
  const npmrc = await readProjectFile(paths, '.npmrc');
  if ('error' in npmrc) return { ok: false, reason: npmrc.error };
  if (npmrc.text !== null) {
    const lookup = npmrcRegistry(npmrc.text);
    if (lookup.kind === 'value') return finish(lookup, 'the project .npmrc', 'project_npmrc');
  }

  // 3. User configuration path.
  const userconfig = envLookup(env, 'npm_config_userconfig');
  if (userconfig.kind === 'error') return { ok: false, reason: userconfig.reason };
  let userPath: string;
  if (userconfig.kind === 'value') {
    if (!path.isAbsolute(userconfig.value)) {
      return { ok: false, reason: 'npm_config_userconfig is not an absolute path' };
    }
    userPath = userconfig.value;
  } else {
    userPath = path.join(home, '.npmrc');
  }

  // A parent folder's .npmrc (a workspace root, for instance) may set the registry: not used.
  for (const file of parentNpmrcFiles(paths.root)) {
    if (samePath(file, userPath, platform)) continue;
    const parent = await readOutside(readUser, file, 'an .npmrc in a parent folder');
    if ('error' in parent) return { ok: false, reason: parent.error };
    if (parent.text !== null && npmrcRegistry(parent.text).kind === 'value') {
      return {
        ok: false,
        reason: 'an .npmrc in a parent folder sets a registry; set it in the project .npmrc',
      };
    }
  }

  // 4. User configuration (read-only, capped, only the registry key).
  const user = await readOutside(readUser, userPath, 'the user .npmrc');
  if ('error' in user) return { ok: false, reason: user.error };
  if (user.text !== null) {
    const lookup = npmrcRegistry(user.text);
    if (lookup.kind === 'value') return finish(lookup, 'the user .npmrc', 'user_npmrc');
  }
  if (pm === 'yarn') {
    const userYarnrc = await readOutside(readUser, path.join(home, '.yarnrc'), 'the user .yarnrc');
    if ('error' in userYarnrc) return { ok: false, reason: userYarnrc.error };
    if (userYarnrc.text !== null && yarnrcRegistry(userYarnrc.text).kind !== 'none') {
      return { ok: false, reason: 'the user .yarnrc sets a registry' };
    }
  }

  // 5. Global configuration: not used; a registry there makes the registry unresolved.
  for (const file of input.globalConfigFiles ?? globalConfigFiles(env, platform)) {
    const global = await readOutside(readUser, file, 'the global npmrc');
    if ('error' in global) return { ok: false, reason: global.error };
    if (global.text !== null && npmrcRegistry(global.text).kind === 'value') {
      return {
        ok: false,
        reason: 'the global npmrc sets a registry; set it in the project or user .npmrc',
      };
    }
  }

  // 6. Default.
  const fallback = pm === 'yarn' ? DEFAULT_YARN_REGISTRY : DEFAULT_NPM_REGISTRY;
  return finish({ kind: 'value', value: fallback }, 'the default', 'default');
}
