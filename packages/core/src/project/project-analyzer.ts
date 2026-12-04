import { resolve } from 'node:path';
import { cacheAnalysis, readCachedAnalysis, type AnalysisDependencies } from './analysis-cache.js';
import { recordLaunchPlan } from './launch-planner.js';
import { defaultFiles } from './project-files.js';
import { hashFiles } from './project-fingerprint.js';
import { extractSnapshotRoutes } from './route-extractor.js';
import { isDemoFile, isOpenApiFile, passwordField, readSnapshot, type ProjectSnapshot } from './snapshot.js';
import type { ProjectAnalysis } from './types.js';

const demoPatterns: readonly (readonly [string, RegExp])[] = [
  ['test@', /\btest@/i],
  ['admin@', /\badmin@/i],
  ['password', /\bpassword\b|\b(?:[A-Z]+_)+PASSWORD\b/i],
];

function containsPasswordForm(content: string): boolean {
  if (!passwordField.test(content)) return false;
  for (const form of content.matchAll(/<form\b[^>]*>[\s\S]*?<\/form\s*>/gi)) {
    if (passwordField.test(form[0])) return true;
  }
  return false;
}

function discover(snapshot: ProjectSnapshot, fingerprint: string): ProjectAnalysis {
  const { routes } = extractSnapshotRoutes(snapshot);
  const frameworks = new Set<string>();
  for (const pkg of snapshot.packages.values()) {
    for (const framework of pkg.frameworks) frameworks.add(framework);
  }
  const hints = new Set<string>();
  const openApiCandidates: string[] = [];
  let hasPasswordForm = false;
  for (const [file, content] of snapshot.files) {
    if (isOpenApiFile(file)) openApiCandidates.push(file);
    if (isDemoFile(file)) {
      for (const [hint, pattern] of demoPatterns) if (pattern.test(content)) hints.add(hint);
    }
    if (!hasPasswordForm) hasPasswordForm = containsPasswordForm(content);
  }
  const login = routes.some(({ path }) => /(?:^|\/)(?:login|log-in|sign-in|signin)(?:\/|$)/i.test(path));
  return {
    root: snapshot.root,
    packageManager: snapshot.workspace.packageManager,
    frameworks: [...frameworks].sort(),
    workspaces: snapshot.workspace.workspaces,
    hasAuth: login && hasPasswordForm,
    demoCredentialHints: [...hints].sort(),
    routes,
    openApiCandidates: openApiCandidates.sort(),
    fingerprint,
  };
}

export async function analyzeProject(root: string, deps: AnalysisDependencies = defaultFiles): Promise<ProjectAnalysis> {
  const snapshot = await readSnapshot(resolve(root), deps);
  const fingerprint = hashFiles(snapshot.files);
  const cached = readCachedAnalysis(deps, snapshot.root, fingerprint);
  const analysis = cached ?? discover(snapshot, fingerprint);
  if (!cached) cacheAnalysis(deps, analysis, snapshot.packages.get('')?.name);
  recordLaunchPlan(analysis, snapshot);
  return analysis;
}
