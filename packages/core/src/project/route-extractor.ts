import { resolve } from 'node:path';
import { extractAstRoutes } from './ast-routes.js';
import { defaultFiles, relativeJoin } from './project-files.js';
import { jsRouteFile, nextRouteFile, readSnapshot, type ProjectSnapshot } from './snapshot.js';
import type { ProjectFiles, RouteEntry } from './types.js';

interface RouteResult {
  status: 'ok' | 'unknown';
  routes: RouteEntry[];
}

const astFrameworks = new Set(['express', 'fastify', 'hono', 'nestjs', 'react-router', 'vue-router']);

function atLine(content: string, offset: number): number {
  return content.slice(0, offset).split('\n').length;
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function nextRoutes(file: string, content: string, output: RouteEntry[], projectFile: string): void {
  const segments = file.replace(/^src\//, '').replace(/\.[^.]+$/, '').split('/');
  const router = segments.shift();
  const leaf = segments.pop();
  if (router === 'app') {
    if (segments.some((part) => part.startsWith('_') || /^\(\.{1,3}\)/.test(part))) return;
    const route = segments.filter((part) => !part.startsWith('(') && !part.startsWith('@'));
    const path = `/${route.join('/')}`;
    const entry: RouteEntry = { path, source: 'nextjs-app', file: projectFile, line: 1 };
    if (leaf === 'route') {
      const methods = [...content.matchAll(/^\s*export\s+(?:async\s+)?(?:function\s*\*?|const|let)\s+(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b/gm)];
      if (methods.length > 0) {
        for (const match of methods) {
          const method = match[1];
          if (method) output.push({ ...entry, method, line: atLine(content, match.index + match[0].indexOf('export')) });
        }
        return;
      }
    }
    output.push(entry);
  } else if (leaf && !/^_(?:app|document|error)$/.test(leaf) && !leaf.endsWith('.d')) {
    if (leaf !== 'index') segments.push(leaf);
    output.push({ path: `/${segments.join('/')}`, source: 'nextjs-pages', file: projectFile, line: 1 });
  }
}

function laravelRoutes(local: string, file: string, content: string, routes: RouteEntry[]): void {
  for (const match of content.matchAll(/^[ \t]*Route::(get|post|put|patch|delete|options|head|any|view|redirect)\s*\(\s*(['"])(.*?)\2/gim)) {
    const [, verb, , raw] = match;
    if (verb === undefined || raw === undefined) continue;
    const prefix = local === 'routes/api.php' ? '/api' : '';
    const method = /^(?:view|redirect)$/i.test(verb) ? 'GET' : verb.toLowerCase() === 'any' ? 'ALL' : verb.toUpperCase();
    routes.push({ path: `${prefix}/${raw.replace(/^\/+|\/+$/g, '')}`.replace(/\/$/, '') || '/', source: 'laravel', file, line: atLine(content, match.index), method });
  }
}

function railsRoutes(file: string, content: string, routes: RouteEntry[]): void {
  for (const match of content.matchAll(/^[ \t]*(?:(root)\b|(get|post|put|patch|delete|options|head)\s*\(?\s*(['"])(.*?)\3)/gm)) {
    const [, root, verb, , raw] = match;
    if (root) routes.push({ path: '/', source: 'rails', file, line: atLine(content, match.index), method: 'GET' });
    else if (verb !== undefined && raw !== undefined) {
      routes.push({ path: `/${raw.replace(/^\/+/, '')}`, source: 'rails', file, line: atLine(content, match.index), method: verb.toUpperCase() });
    }
  }
}

export function extractSnapshotRoutes(
  snapshot: ProjectSnapshot,
  onlyFrameworks?: ReadonlySet<string>,
): RouteResult {
  const routes: RouteEntry[] = [];
  let supported = false;
  for (const [directory, pkg] of snapshot.packages) {
    const frameworks = onlyFrameworks ?? pkg.frameworks;
    const ast = [...astFrameworks].some((framework) => frameworks.has(framework));
    const next = frameworks.has('nextjs') || frameworks.has('next');
    const laravel = frameworks.has('laravel');
    const rails = frameworks.has('rails');
    if (!ast && !next && !laravel && !rails) continue;
    supported = true;
    for (const [local, content] of pkg.files) {
      const file = relativeJoin(directory, local);
      if (next && nextRouteFile(local)) nextRoutes(local, content, routes, file);
      if (laravel && /^routes\/[^/]+\.php$/.test(local)) laravelRoutes(local, file, content, routes);
      if (rails && local === 'config/routes.rb') railsRoutes(file, content, routes);
      if (ast && jsRouteFile(local, content)) {
        extractAstRoutes(file, content, frameworks, (path, source, line, method) => {
          const route: RouteEntry = { path, source, file, line };
          if (method !== undefined) route.method = method;
          routes.push(route);
        });
      }
    }
  }

  routes.sort((a, b) => compareText(a.file, b.file) || a.line - b.line ||
    compareText(a.path, b.path) || compareText(a.source, b.source) || compareText(a.method ?? '', b.method ?? ''));
  const seen = new Set<string>();
  return { status: supported ? 'ok' : 'unknown', routes: routes.filter(({ path, method, source, file, line }) => {
    const key = JSON.stringify([path, method, source, file, line]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }) };
}

/** Extracts routes for detected frameworks, or explicitly supplied framework names. */
export async function extractRoutes(
  root: string,
  deps: ProjectFiles = defaultFiles,
  frameworks?: readonly string[],
): Promise<RouteResult> {
  const selected = frameworks === undefined ? undefined : new Set(frameworks);
  if (selected && ![...astFrameworks, 'nextjs', 'next', 'laravel', 'rails'].some((name) => selected.has(name))) {
    return { status: 'unknown', routes: [] };
  }
  return extractSnapshotRoutes(await readSnapshot(resolve(root), deps), selected);
}
