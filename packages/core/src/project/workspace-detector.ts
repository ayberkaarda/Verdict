import { join, posix, resolve } from 'node:path';
import {
  asRecord,
  defaultFiles,
  listEntries,
  parseJson,
  readOptional,
  relativeJoin,
} from './project-files.js';
import type { LaunchPlan, PackageManager, ProjectFiles } from './types.js';

export const lockfiles = new Map<string, PackageManager>([
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
]);

export interface PackageManifest {
  name: string | undefined;
  scripts: ReadonlyMap<string, string>;
  dependencies: ReadonlySet<string>;
}

export interface WorkspaceLayout {
  kind: LaunchPlan['kind'];
  packageManager: PackageManager;
  workspaces: string[];
}

export interface WorkspaceSnapshot extends WorkspaceLayout {
  rootEntries: string[];
  files: Map<string, string>;
  packages: Map<string, PackageManifest>;
}

function manifest(value: Record<string, unknown> | undefined): PackageManifest {
  const scripts = new Map<string, string>();
  for (const [name, command] of Object.entries(asRecord(value?.['scripts']) ?? {})) {
    if (typeof command === 'string' && command.trim() !== '') scripts.set(name, command);
  }
  const dependencies = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    for (const name of Object.keys(asRecord(value?.[field]) ?? {})) dependencies.add(name);
  }
  const name = value?.['name'];
  return {
    name: typeof name === 'string' && name.trim() !== '' ? name : undefined,
    scripts,
    dependencies,
  };
}

function npmPatterns(workspaces: unknown): string[] {
  const patterns: unknown = Array.isArray(workspaces)
    ? workspaces
    : asRecord(workspaces)?.['packages'];
  return Array.isArray(patterns)
    ? patterns.filter((item): item is string => typeof item === 'string')
    : [];
}

// Read the workspace file's top-level packages list (block or flow syntax).
function pnpmPatterns(yaml: string): string[] {
  const lines = yaml.replace(/^\uFEFF/, '').split(/\r?\n/);
  const first = lines.findIndex((line) => /^packages[ \t]*:/.test(line));
  if (first === -1) return [];
  const header = lines[first] ?? '';
  const inline = /:\s*\[(.*)\]\s*(?:#.*)?$/.exec(header)?.[1];
  const items = inline?.split(/,(?![^{}]*\})/) ?? [];
  if (inline === undefined) {
    for (const line of lines.slice(first + 1)) {
      const value = /^\s*-\s+(.+)$/.exec(line)?.[1];
      if (value !== undefined) items.push(value);
      else if (/^[^\s#]/.test(line)) break;
    }
  }
  return items.map((item) =>
    item.trim().replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2'),
  );
}

function packageManager(entries: string[], declared: unknown): PackageManager {
  const detected = [...lockfiles].filter(([file]) => entries.includes(file)).map(([, pm]) => pm);
  const explicit =
    typeof declared === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(declared)?.[1] : undefined;
  if (explicit === 'npm' || explicit === 'pnpm' || explicit === 'yarn' || explicit === 'bun') {
    if (detected.length === 0 || detected.includes(explicit)) return explicit;
  }
  return detected[0] ?? (entries.includes('pnpm-workspace.yaml') ? 'pnpm' : 'npm');
}

export function orchestratesDev(command: string | undefined): boolean {
  return (
    command !== undefined &&
    /(?:^|[\s/\\"'])(?:concurrently|npm-run-all|run-p|run-s|turbo)(?=[\s"']|$)/.test(command)
  );
}

const globCharacters = /[*?[\]{}()]/;

async function findPackages(
  root: string,
  deps: ProjectFiles,
  patterns: string[],
): Promise<Map<string, string>> {
  const included = new Map<string, string>();
  const directories = new Map<string, Promise<string[]>>();
  const lookup = (relative: string): Promise<string[]> => {
    const cached = directories.get(relative);
    if (cached) return cached;
    const entries = listEntries(deps, root, relative);
    directories.set(relative, entries);
    return entries;
  };

  for (const raw of patterns) {
    const exclude = raw.startsWith('!');
    const pattern = (exclude ? raw.slice(1) : raw).replace(/^\.\//, '').replace(/\/+$/, '');
    if (
      !pattern ||
      pattern.startsWith('/') ||
      /[\\:]/.test(pattern) ||
      pattern.includes('\0') ||
      pattern.split('/').includes('..')
    ) continue;
    if (exclude) {
      for (const directory of included.keys()) {
        if (posix.matchesGlob(directory, pattern)) included.delete(directory);
      }
      continue;
    }

    const parts = pattern.split('/');
    const firstGlob = parts.findIndex((part) => globCharacters.test(part));
    const prefix = firstGlob === -1 ? parts : parts.slice(0, firstGlob);
    const maxDepth = /\*\*|[{}]/.test(pattern) ? Infinity : parts.length;
    const pending = [''];
    while (pending.length > 0) {
      const directory = pending.pop();
      if (directory === undefined) break;
      const entries = await lookup(directory);
      if (
        directory !== '' &&
        entries.includes('package.json') &&
        posix.matchesGlob(directory, pattern)
      ) {
        const text = await readOptional(deps, join(root, directory, 'package.json'));
        if (text !== undefined && asRecord(parseJson(text))) included.set(directory, text);
      }
      const depth = directory === '' ? 0 : directory.split('/').length;
      if (depth >= maxDepth) continue;
      const expected = prefix[depth];
      for (const name of entries) {
        if (expected === undefined || name === expected) pending.push(relativeJoin(directory, name));
      }
    }
  }
  return included;
}

export async function readWorkspace(root: string, deps: ProjectFiles): Promise<WorkspaceSnapshot> {
  const rootEntries = await listEntries(deps, root, '');
  const files = new Map<string, string>();
  for (const name of ['package.json', 'pnpm-workspace.yaml', 'turbo.json']) {
    if (!rootEntries.includes(name)) continue;
    const text = await readOptional(deps, join(root, name));
    if (text !== undefined) files.set(name, text);
  }
  const rootJson = asRecord(parseJson(files.get('package.json')));
  const rootPackage = manifest(rootJson);
  const pnpm = files.get('pnpm-workspace.yaml');
  const jsPatterns = npmPatterns(rootJson?.['workspaces']);
  let patterns = pnpm === undefined ? jsPatterns : pnpmPatterns(pnpm);
  if (pnpm === undefined && patterns.length === 0 && files.has('turbo.json')) {
    patterns = ['apps/*', 'packages/*', 'services/*'];
  }
  const matched = await findPackages(root, deps, patterns);
  const workspaces = [...matched.keys()].sort();
  const packages = new Map([['', rootPackage]]);
  for (const directory of workspaces) {
    const text = matched.get(directory);
    if (text === undefined) continue;
    files.set(relativeJoin(directory, 'package.json'), text);
    packages.set(directory, manifest(asRecord(parseJson(text))));
  }
  let kind: LaunchPlan['kind'] = workspaces.length > 0 ? 'multi' : 'single';
  if (orchestratesDev(rootPackage.scripts.get('dev'))) kind = 'root-script';
  return {
    kind,
    packageManager: packageManager(rootEntries, rootJson?.['packageManager']),
    workspaces,
    rootEntries,
    files,
    packages,
  };
}

/** Reports workspace package directories in project-relative, sorted order. */
export async function detectWorkspace(
  root: string,
  deps: ProjectFiles = defaultFiles,
): Promise<WorkspaceLayout> {
  const { kind, packageManager: pm, workspaces } = await readWorkspace(resolve(root), deps);
  return { kind, packageManager: pm, workspaces };
}
