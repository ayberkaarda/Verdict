// The registry a dependency audit would contact (SPEC §11.3), resolved from the project's
// configuration the way the package manager would, before every audit and for the consent dialog.
//
// npm and pnpm: `npm_config_registry` in the environment (any case) > the project's `.npmrc` >
// the user's `.npmrc` (`npm_config_userconfig` or `~/.npmrc`, read-only, at most 256 KB, only the
// `registry` key is used) > `https://registry.npmjs.org`. Yarn classic additionally honours
// `YARN_REGISTRY` and the project's `.yarnrc` ahead of `.npmrc`; its default is
// `https://registry.yarnpkg.com`. `${VAR}` is replaced from the environment; scoped
// (`@scope:registry`) entries are ignored. Anything Verdict cannot read or interpret makes the
// registry unresolved, and the audit does not run: the spawn pins the registry in the environment,
// so the consented origin is the only one the package manager is pointed at.

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AuditPackageManager, AuditRegistrySource } from '@verdict/shared';
import { normaliseOrigin } from '../../network/origin-set.js';
import type { PathPolicy } from '../../policy/path-policy.js';

export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/';
export const DEFAULT_YARN_REGISTRY = 'https://registry.yarnpkg.com/';
/** Cap for the user `.npmrc` and the project's configuration files. */
export const CONFIG_MAX_BYTES = 256 * 1024;

/**
 * Reads a file outside the workspace (the user `.npmrc`). Resolves null when it does not exist;
 * rejects when it is larger than `maxBytes`, not a regular file, or unreadable.
 */
export type ReadUserFile = (filePath: string, maxBytes: number) => Promise<string | null>;

export interface ResolveAuditRegistryInput {
  /** The project folder; project files are read through it. */
  readonly paths: PathPolicy;
  readonly pm: Exclude<AuditPackageManager, 'bun'>;
  /** Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Home folder for `~/.npmrc`. Default `os.homedir()`. */
  readonly homeDir?: string;
  /** Default: a read-only, size-capped read with `node:fs`. */
  readonly readUserFile?: ReadUserFile;
}

export type AuditRegistryResolution =
  | {
      readonly ok: true;
      /** Canonical origin (`scheme://host[:port]`), what a consent names. */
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

/** `${VAR}` from the environment, `${VAR?}` empty when unset; any other `$` use is refused. */
export function interpolateEnv(
  value: string,
  env: NodeJS.ProcessEnv,
  where: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  const pattern = /\$\{([^${}?]+)(\?)?\}/g;
  // Escapes (`\${X}`) and any `$` outside a plain `${NAME}` are not interpreted: refused.
  if (value.includes('\\') || value.replace(pattern, '').includes('$')) {
    return { ok: false, reason: `the registry in ${where} uses an expression Verdict cannot read` };
  }
  const missing: string[] = [];
  const replaced = value.replace(pattern, (_match, name: string, optional?: string) => {
    const found = envValues(env, name)[0];
    if (found !== undefined) return found;
    if (optional !== '?') missing.push(name);
    return '';
  });
  const [first] = missing;
  if (first !== undefined) {
    return { ok: false, reason: `the registry in ${where} uses \${${first}}, which is not set` };
  }
  return { ok: true, value: replaced };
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

/** Reads a user file read-only with a size cap; null when it does not exist. */
export const readUserFileCapped: ReadUserFile = async (filePath, maxBytes) => {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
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

/** A project file through the PathPolicy; null when absent, an error lookup when unreadable. */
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

function finish(
  lookup: Extract<Lookup, { kind: 'value' }>,
  where: string,
  source: AuditRegistrySource,
  env: NodeJS.ProcessEnv,
): AuditRegistryResolution {
  const interpolated = interpolateEnv(lookup.value, env, where);
  if (!interpolated.ok) return { ok: false, reason: interpolated.reason };
  const value = interpolated.value.trim();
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
  let origin: string;
  try {
    origin = normaliseOrigin(url);
  } catch {
    return { ok: false, reason: `the registry in ${where} has no usable origin` };
  }
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return { ok: true, origin, url: url.href, source };
}

/** Resolves the registry the audit would contact. Reads files only; contacts nothing. */
export async function resolveAuditRegistry(
  input: ResolveAuditRegistryInput,
): Promise<AuditRegistryResolution> {
  const { paths, pm } = input;
  const env = input.env ?? process.env;
  const readUser = input.readUserFile ?? readUserFileCapped;

  // 1. Environment.
  const envNames =
    pm === 'yarn' ? ['YARN_REGISTRY', 'npm_config_registry'] : ['npm_config_registry'];
  for (const name of envNames) {
    const lookup = envLookup(env, name);
    if (lookup.kind === 'error') return { ok: false, reason: lookup.reason };
    if (lookup.kind === 'value') return finish(lookup, `the ${name} variable`, 'env', env);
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
      if (lookup.kind === 'value') return finish(lookup, '.yarnrc', 'project_yarnrc', env);
    }
  }
  const npmrc = await readProjectFile(paths, '.npmrc');
  if ('error' in npmrc) return { ok: false, reason: npmrc.error };
  if (npmrc.text !== null) {
    const lookup = npmrcRegistry(npmrc.text);
    if (lookup.kind === 'value') return finish(lookup, 'the project .npmrc', 'project_npmrc', env);
  }

  // 3. User configuration (read-only, capped, only the registry key).
  const userconfig = envLookup(env, 'npm_config_userconfig');
  if (userconfig.kind === 'error') return { ok: false, reason: userconfig.reason };
  let userPath: string;
  if (userconfig.kind === 'value') {
    if (!path.isAbsolute(userconfig.value)) {
      return { ok: false, reason: 'npm_config_userconfig is not an absolute path' };
    }
    userPath = userconfig.value;
  } else {
    userPath = path.join(input.homeDir ?? os.homedir(), '.npmrc');
  }
  let userText: string | null;
  try {
    userText = await readUser(userPath, CONFIG_MAX_BYTES);
  } catch {
    return { ok: false, reason: 'the user .npmrc could not be read (or is larger than 256 KB)' };
  }
  if (userText !== null) {
    const lookup = npmrcRegistry(userText);
    if (lookup.kind === 'value') return finish(lookup, 'the user .npmrc', 'user_npmrc', env);
  }

  // 4. Default.
  const fallback = pm === 'yarn' ? DEFAULT_YARN_REGISTRY : DEFAULT_NPM_REGISTRY;
  return finish({ kind: 'value', value: fallback }, 'the default', 'default', env);
}
