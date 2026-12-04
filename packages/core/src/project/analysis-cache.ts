import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { VerdictDb } from '../db/database.js';
import { projects } from '../db/schema.js';
import { asRecord, parseJson } from './project-files.js';
import type { ProjectAnalysis, ProjectFiles, RouteEntry } from './types.js';

const sources: ReadonlySet<string> = new Set<RouteEntry['source']>([
  'nextjs-app',
  'nextjs-pages',
  'react-router',
  'vue-router',
  'express',
  'fastify',
  'nestjs',
  'hono',
  'laravel',
  'rails',
]);
const memory = new WeakMap<ProjectFiles, ProjectAnalysis>();

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

function routeEntry(value: unknown): boolean {
  const route = asRecord(value);
  return (
    route !== undefined &&
    typeof route['path'] === 'string' &&
    typeof route['file'] === 'string' &&
    typeof route['source'] === 'string' &&
    sources.has(route['source']) &&
    typeof route['line'] === 'number' &&
    Number.isInteger(route['line']) &&
    route['line'] > 0 &&
    (route['method'] === undefined || typeof route['method'] === 'string')
  );
}

function isAnalysis(value: unknown, root: string, fingerprint: string): value is ProjectAnalysis {
  const analysis = asRecord(value);
  const pm = analysis?.['packageManager'];
  return (
    analysis?.['root'] === root &&
    analysis['fingerprint'] === fingerprint &&
    (pm === 'npm' || pm === 'pnpm' || pm === 'yarn' || pm === 'bun') &&
    strings(analysis['frameworks']) &&
    strings(analysis['workspaces']) &&
    typeof analysis['hasAuth'] === 'boolean' &&
    strings(analysis['demoCredentialHints']) &&
    strings(analysis['openApiCandidates']) &&
    Array.isArray(analysis['routes']) &&
    analysis['routes'].every(routeEntry)
  );
}

export interface AnalysisDependencies extends ProjectFiles {
  /** Use the existing project row as the persistent analysis cache. The root should be canonical. */
  db?: VerdictDb;
}

export function readCachedAnalysis(
  deps: AnalysisDependencies,
  root: string,
  fingerprint: string,
): ProjectAnalysis | undefined {
  if (!deps.db) {
    const recent = memory.get(deps);
    return recent?.root === root && recent.fingerprint === fingerprint
      ? structuredClone(recent)
      : undefined;
  }
  const row = deps.db
    .select({ analysis: projects.analysisJson })
    .from(projects)
    .where(and(eq(projects.path, root), eq(projects.fingerprint, fingerprint)))
    .get();
  const analysis = parseJson(row?.analysis ?? undefined);
  return isAnalysis(analysis, root, fingerprint) ? analysis : undefined;
}

export function cacheAnalysis(
  deps: AnalysisDependencies,
  analysis: ProjectAnalysis,
  name: string | undefined,
): void {
  if (!deps.db) {
    memory.set(deps, structuredClone(analysis));
    return;
  }
  const { root, fingerprint } = analysis;
  const analysisJson = JSON.stringify(analysis);
  deps.db
    .insert(projects)
    .values({
      id: randomUUID(),
      path: root,
      name: name ?? (basename(root) || root),
      fingerprint,
      analysisJson,
      createdAt: Date.now(),
    })
    .onConflictDoUpdate({ target: projects.path, set: { fingerprint, analysisJson } })
    .run();
}
