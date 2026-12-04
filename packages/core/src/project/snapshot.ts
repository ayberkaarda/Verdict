import { join, posix } from 'node:path';
import { asRecord, listEntries, parseJson, readOptional, relativeJoin } from './project-files.js';
import type { ProjectFiles } from './types.js';
import { lockfiles, readWorkspace, scriptEntries, type PackageManifest, type WorkspaceSnapshot } from './workspace-detector.js';

const jsFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|astro|php|rb|html|erb|twig)$/i;
const openApiFile = /^(?:openapi|swagger)\.(?:json|ya?ml)$/i;
const readmeFile = /^readme(?:\.[a-z0-9]+)?$/i;
const seedFile = /(?:^|[./_-])(?:seed|seeds|seeders)(?:[./_-]|$)/i;
const envFile = /^\.env(?:\.(?:example|local|development|development\.local))?$/;
const configFile = /(?:^|[.-])config(?:\.|$)|^(?:tsconfig(?:\..+)?\.json|nest-cli\.json|angular\.json|pnpm-workspace\.yaml|turbo\.json|\.npmrc|\.yarnrc(?:\.yml)?|Gemfile(?:\.lock)?|composer\.(?:json|lock)|artisan)$/i;
const routeSyntax = /\b(?:get|post|put|patch|delete|all|options|head|route|createBrowserRouter|createHashRouter|createRouter|Controller)\b/i;
const routeLocation = /(?:^|[/.])(?:routes?|routers?|controllers?)(?:[/.]|$)/i;
const portSyntax = /\bprocess\.env\.PORT\b|\.listen\s*\(/;

export const passwordField = /<(?:input|[\w.]*Input)\b[^>]*\stype\s*=\s*(?:["']password["']|\{\s*["']password["']\s*\}|password(?=[\s/>]))/i;

const frameworkDependencies: readonly (readonly [string, string])[] = [
  ['next', 'nextjs'],
  ['react-router', 'react-router'],
  ['react-router-dom', 'react-router'],
  ['vue-router', 'vue-router'],
  ['express', 'express'],
  ['fastify', 'fastify'],
  ['@nestjs/core', 'nestjs'],
  ['@nestjs/common', 'nestjs'],
  ['hono', 'hono'],
  ['vite', 'vite'],
  ['react', 'react'],
  ['vue', 'vue'],
  ['nuxt', 'nuxt'],
  ['svelte', 'svelte'],
  ['@sveltejs/kit', 'sveltekit'],
  ['astro', 'astro'],
  ['@angular/core', 'angular'],
  ['@remix-run/react', 'remix'],
  ['react-scripts', 'react-scripts'],
  ['gatsby', 'gatsby'],
  ['koa', 'koa'],
  ['@solidjs/start', 'solidstart'],
];

export const htmlFrameworks = new Set([
  'nextjs', 'react-router', 'vue-router', 'vite', 'react', 'vue', 'nuxt', 'svelte', 'sveltekit',
  'astro', 'angular', 'remix', 'react-scripts', 'gatsby', 'solidstart', 'rails', 'laravel',
]);

const frameworkConfigs: readonly (readonly [RegExp, string])[] = [
  [/^next\.config\./, 'nextjs'],
  [/^vite\.config\./, 'vite'],
  [/^nuxt\.config\./, 'nuxt'],
  [/^vue\.config\./, 'vue'],
  [/^svelte\.config\./, 'svelte'],
  [/^astro\.config\./, 'astro'],
  [/^angular\.json$/, 'angular'],
  [/^nest-cli\.json$/, 'nestjs'],
];

export interface PackageSnapshot extends PackageManifest {
  /** Files keyed by paths relative to this package. */
  files: Map<string, string>;
  frameworks: Set<string>;
  frameworkDependencies: Set<string>;
}

export interface ProjectSnapshot {
  root: string;
  workspace: WorkspaceSnapshot;
  files: Map<string, string>;
  packages: Map<string, PackageSnapshot>;
}

export function nextRouteFile(file: string): boolean {
  return jsFile.test(file) && /^(?:src\/)?(?:app\/(?:.*\/)?(?:page|route)\.[^.]+|pages\/)/.test(file);
}

export function jsRouteFile(file: string, content: string): boolean {
  return jsFile.test(file) && !/\.d\.[cm]?ts$/.test(file) && routeSyntax.test(content);
}

export function isReadme(file: string): boolean {
  return readmeFile.test(posix.basename(file));
}

export function isDemoFile(file: string): boolean {
  return posix.basename(file) === '.env.example' || isReadme(file) || seedFile.test(file);
}

export function isOpenApiFile(file: string): boolean {
  return openApiFile.test(posix.basename(file));
}

function owner(packages: Map<string, PackageSnapshot>, file: string): string {
  for (let directory = posix.dirname(file); directory !== '.'; directory = posix.dirname(directory)) {
    if (packages.has(directory)) return directory;
  }
  return '';
}

function remember(file: string, content: string): boolean {
  const name = posix.basename(file);
  return (
    name === 'package.json' || lockfiles.has(name) || isConfig(file) || envFile.test(name) ||
    isOpenApiFile(file) || isDemoFile(file) || nextRouteFile(file) ||
    (sourceFile.test(name) && routeLocation.test(file)) || jsRouteFile(file, content) ||
    passwordField.test(content) || (jsFile.test(name) && portSyntax.test(content))
  );
}

function isConfig(file: string): boolean {
  return configFile.test(posix.basename(file)) || (file.startsWith('config/') && /\.[a-z0-9]+$/i.test(file));
}

function isCandidate(file: string): boolean {
  const name = posix.basename(file);
  return sourceFile.test(name) || name === 'package.json' || lockfiles.has(name) ||
    isConfig(file) || envFile.test(name) || isOpenApiFile(file) ||
    (isDemoFile(file) && /\.(?:md|txt|sql|json|ya?ml)$/i.test(name)) || isReadme(file);
}

export async function readSnapshot(root: string, deps: ProjectFiles): Promise<ProjectSnapshot> {
  const workspace = await readWorkspace(root, deps);
  const files = new Map(workspace.files);
  const packages = new Map<string, PackageSnapshot>();
  const entriesByPackage = new Map<string, Set<string>>();
  for (const [directory, pkg] of workspace.packages) {
    const detected = frameworkDependencies.filter(([dep]) => pkg.dependencies.has(dep)).map(([, framework]) => framework);
    packages.set(directory, { ...pkg, files: new Map(), frameworks: new Set(detected), frameworkDependencies: new Set(detected) });
    entriesByPackage.set(directory, new Set([...pkg.scripts.values()].flatMap(scriptEntries)));
  }

  const pending = workspace.rootEntries.slice();
  while (pending.length > 0) {
    const file = pending.pop();
    if (file === undefined) break;
    const directory = owner(packages, file);
    const local = directory === '' ? file : file.slice(directory.length + 1);
    const pkg = packages.get(directory);
    if (isCandidate(local)) {
      const content = files.get(file) ?? await readOptional(deps, join(root, file));
      if (content !== undefined) {
        if (remember(local, content) || entriesByPackage.get(directory)?.has(local)) {
          files.set(file, content);
          pkg?.files.set(local, content);
        }
        continue;
      }
    }
    for (const name of await listEntries(deps, root, file)) pending.push(relativeJoin(file, name));
  }

  for (const pkg of packages.values()) {
    for (const [pattern, framework] of frameworkConfigs) {
      if ([...pkg.files.keys()].some((file) => !file.includes('/') && pattern.test(file))) pkg.frameworks.add(framework);
    }
    const composer = asRecord(parseJson(pkg.files.get('composer.json')));
    if (pkg.files.has('artisan') || pkg.files.has('routes/web.php') || asRecord(composer?.['require'])?.['laravel/framework'] !== undefined) {
      pkg.frameworks.add('laravel');
    }
    if (pkg.files.has('config/routes.rb') || /^\s*gem\s+['"]rails['"]/m.test(pkg.files.get('Gemfile') ?? '')) {
      pkg.frameworks.add('rails');
    }
  }
  return { root, workspace, files, packages };
}
