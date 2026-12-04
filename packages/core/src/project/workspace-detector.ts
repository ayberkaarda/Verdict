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
  launchScripts: ReadonlyMap<string, LaunchScript> | undefined;
}

type LaunchScript = 'dev' | 'start';

export function launchScript(pkg: PackageManifest): LaunchScript | undefined {
  return pkg.scripts.has('dev') ? 'dev' : pkg.scripts.has('start') ? 'start' : undefined;
}

export function scriptEntries(command: string): string[] {
  const entries: string[] = [];
  const invocation = /(?:^|[\s;&|"'])(?:node|tsx|ts-node(?:-esm)?|nodemon|vite-node|bun(?:\s+run)?|deno\s+run)(?:\s+--[\w-]+(?:=[^\s"']+)?)*/g;
  for (const match of command.matchAll(invocation)) {
    const args = command.slice(match.index + match[0].length);
    const file = /^\s+(?:(["'])([\w./\\ -]+)\1|([\w./\\-]+))(?=[\s;&|"']|$)/.exec(args);
    const entry = posix.normalize((file?.[2] ?? file?.[3] ?? '').replaceAll('\\', '/'));
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(entry) || entry.startsWith('/') || entry.startsWith('../')) continue;
    const relative = /^(?:dist|build)\/(.+)$/.exec(entry)?.[1];
    // Build outputs may not exist yet. Look for the corresponding source path.
    for (const path of relative === undefined ? [entry] : [entry, `src/${relative}`, relative]) {
      const typescript = path.replace(/\.([cm]?)js(x?)$/i, '.$1ts$2');
      entries.push(path);
      if (typescript !== path) entries.push(typescript);
    }
  }
  return entries;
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

// Only split commands whose arguments can be read without shell expansion or operators.
function commandWords(command: string): string[] {
  const input = command.trim();
  if (/[\r\n]/.test(input)) return [];
  const matches = [...input.matchAll(/(?:^|\s+)(?:"([^"\\$`%]*)"|'([^'\\$`%]*)'|([\w@./,:=*+-]+))(?=\s|$)/g)];
  if (matches.map(([word]) => word).join('') !== input) return [];
  return matches.map(([, double, single, bare]) => double ?? single ?? bare ?? '');
}

function concurrentCommands(args: string[]): string[] | undefined {
  const commands: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '-k' || arg === '--kill-others' || arg === '--kill-others-on-fail') continue;
    if (/^(?:-n|--names|-c|--prefix-colors)(?:=[\w.,-]+)?$/.test(arg)) {
      if (!arg.includes('=')) {
        index += 1;
        if (!/^\w[\w.,-]*$/.test(args[index] ?? '')) return undefined;
      }
      continue;
    }
    if (arg.startsWith('-')) return undefined;
    commands.push(arg);
  }
  return commands;
}

function findWorkspace(
  packages: ReadonlyMap<string, PackageManifest>,
  selector: string,
  by: 'directory' | 'name' | 'either',
): string | undefined {
  const path = selector.replace(/^\.\//, '').replace(/\/$/, '');
  const matches = [...packages].filter(([directory, pkg]) => directory !== '' &&
    ((by !== 'name' && directory === path) || (by !== 'directory' && pkg.name === selector)));
  return matches.length === 1 ? matches[0]?.[0] : undefined;
}

function resolveWorkspaceCommand(
  command: string,
  root: PackageManifest,
  packages: ReadonlyMap<string, PackageManifest>,
  aliases: ReadonlySet<string>,
): readonly [string, LaunchScript] | undefined {
  const words = commandWords(command);
  if (words.some((word) => /\s/.test(word))) return undefined;
  const invocation = words.join(' ');
  const byDirectory = /^(?:pnpm (?:--dir|-C)|bun --cwd)(?:=| )(\S+) (?:run )?(dev|start)$/.exec(invocation);
  const byName = /^(?:pnpm (?:--filter|-F)(?:=| )|yarn workspace )(\S+) (?:run )?(dev|start)$/.exec(invocation);
  const npmPrefix = /^npm (--prefix|--workspace|-w)(?:=| )(\S+) (?:run (dev|start)|(start))$/.exec(invocation);
  const npmSuffix = /^npm (?:run (dev|start)|(start)) (--prefix|--workspace|-w)(?:=| )(\S+)$/.exec(invocation);
  const selector = byDirectory?.[1] ?? byName?.[1] ?? npmPrefix?.[2] ?? npmSuffix?.[4];
  const script = byDirectory?.[2] ?? byName?.[2] ?? npmPrefix?.[3] ?? npmPrefix?.[4] ?? npmSuffix?.[1] ?? npmSuffix?.[2];
  if (selector !== undefined && (script === 'dev' || script === 'start')) {
    const usesDirectory = byDirectory !== null || (npmPrefix?.[1] ?? npmSuffix?.[3]) === '--prefix' || selector.startsWith('./');
    const by = usesDirectory ? 'directory' : byName ? 'name' : 'either';
    const directory = findWorkspace(packages, selector, by);
    return directory !== undefined && packages.get(directory)?.scripts.has(script) ? [directory, script] : undefined;
  }

  const alias = /^(?:npm run|(?:pnpm|yarn|bun)(?: run)?) ([\w:.-]+)$/.exec(invocation)?.[1];
  if (alias === undefined || aliases.has(alias) || root.scripts.has(`pre${alias}`) || root.scripts.has(`post${alias}`)) return undefined;
  const next = root.scripts.get(alias);
  return next === undefined ? undefined : resolveWorkspaceCommand(next, root, packages, new Set([...aliases, alias]));
}

function simpleTurboTask(config: string | undefined, script: LaunchScript): boolean {
  if (config === undefined) return true;
  const json = asRecord(parseJson(config));
  if (!json) return false;
  const tasks = asRecord(json['tasks'] ?? json['pipeline']);
  return Object.entries(tasks ?? {}).every(([name, value]) => {
    if (name === `//#${script}`) return false;
    if (name !== script && !name.endsWith(`#${script}`)) return true;
    const task = asRecord(value);
    return task !== undefined && [task['dependsOn'], task['with']].every((list) =>
      list === undefined || (Array.isArray(list) && list.length === 0));
  });
}

async function workspaceLaunchScripts(
  root: string,
  deps: ProjectFiles,
  files: Map<string, string>,
  packages: ReadonlyMap<string, PackageManifest>,
  pkg: PackageManifest,
  script: LaunchScript,
): Promise<ReadonlyMap<string, LaunchScript> | undefined> {
  if (pkg.scripts.has(`pre${script}`) || pkg.scripts.has(`post${script}`)) return undefined;
  const [runner, ...args] = commandWords(pkg.scripts.get(script) ?? '');
  const targets = new Map<string, LaunchScript>();
  if (runner === 'turbo') {
    const [task, ...options] = args[0] === 'run' ? args.slice(1) : args;
    if ((task !== 'dev' && task !== 'start') || !simpleTurboTask(files.get('turbo.json'), task)) return undefined;
    const directories = new Set<string>();
    for (let index = 0; index < options.length; index += 1) {
      const option = options[index] ?? '';
      if (option === '--parallel') continue;
      const selector = option === '--filter' ? options[index + 1] : /^--filter=(.+)$/.exec(option)?.[1];
      if (selector === undefined) return undefined;
      const directory = findWorkspace(packages, selector, selector.startsWith('./') ? 'directory' : 'name');
      if (directory === undefined) return undefined;
      directories.add(directory);
      if (option === '--filter') index += 1;
    }
    for (const directory of directories.size > 0 ? directories : packages.keys()) {
      if (directory === '') continue;
      if (!packages.get(directory)?.scripts.has(task)) return undefined;
      if ((await listEntries(deps, root, directory)).includes('turbo.json')) {
        const config = await readOptional(deps, join(root, directory, 'turbo.json'));
        if (config !== undefined) files.set(relativeJoin(directory, 'turbo.json'), config);
        if (!simpleTurboTask(config, task)) return undefined;
      }
      targets.set(directory, task);
    }
  } else {
    let commands: string[] | undefined;
    if (runner === 'concurrently') {
      commands = concurrentCommands(args);
    } else if (runner === 'run-p' || (runner === 'npm-run-all' && (args[0] === '--parallel' || args[0] === '-p'))) {
      const patterns = runner === 'run-p' ? args : args.slice(1);
      commands = [];
      for (const pattern of patterns) {
        if (!/^[\w:.*-]+$/.test(pattern) || pattern.startsWith('-')) return undefined;
        const taskGlob = pattern.replaceAll(':', '/');
        const matches = [...pkg.scripts.keys()].filter((name) => posix.matchesGlob(name.replaceAll(':', '/'), taskGlob));
        if (matches.length === 0) return undefined;
        commands.push(...matches.map((name) => `npm run ${name}`));
      }
    }
    if (commands === undefined) return undefined;
    for (const command of commands) {
      const target = resolveWorkspaceCommand(command, pkg, packages, new Set([script]));
      if (target === undefined || targets.has(target[0])) return undefined;
      targets.set(...target);
    }
  }
  return targets.size > 0 ? targets : undefined;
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
  let launchScripts: ReadonlyMap<string, LaunchScript> | undefined;
  const script = launchScript(rootPackage);
  if (script !== undefined && orchestratesDev(rootPackage.scripts.get(script))) {
    launchScripts = await workspaceLaunchScripts(root, deps, files, packages, rootPackage, script);
    kind = launchScripts === undefined ? 'root-script' : launchScripts.size > 1 ? 'multi' : 'single';
  }
  return {
    kind,
    packageManager: packageManager(rootEntries, rootJson?.['packageManager']),
    workspaces,
    rootEntries,
    files,
    packages,
    launchScripts,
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
