// Served web roots for source-map resolution (SPEC §8.3). A browser map fetched from an origin
// names its sources relative to its own URL; to place them in the workspace, each HTML-serving
// origin of the run is mapped to the directories it serves at its root: the frontend's common
// build output folders first (built bundles), then the service directory itself (dev servers).
// Every candidate is still resolved through PathPolicy, so a folder that does not exist or lies
// outside the workspace yields nothing.

import path from 'node:path';
import type { WebRoot } from '../analysis/stack/source-paths.js';
import type { LaunchPlan } from '../project/types.js';

/** Build output folders served at the root of a frontend origin, best first. */
const BUILD_DIRS = ['dist', 'build', 'out'] as const;

export interface WebRootsInput {
  readonly plan: LaunchPlan | null;
  /** Each launched service's origin, or null when it did not start. */
  readonly origins: ReadonlyMap<string, string | null>;
  /** Without a workspace no source is placed. */
  readonly workspaceRoot: string | undefined;
  /** The attached app's origin, served from the workspace root. */
  readonly attachOrigin?: string;
}

function rootsOf(origin: string, directory: string): WebRoot[] {
  return [
    ...BUILD_DIRS.map((dir) => ({ origin, directory: path.join(directory, dir) })),
    { origin, directory },
  ];
}

export function webRootsFor(input: WebRootsInput): WebRoot[] {
  const { workspaceRoot } = input;
  if (workspaceRoot === undefined) return [];
  const roots: WebRoot[] = [];
  for (const service of input.plan?.services ?? []) {
    const origin = input.origins.get(service.name);
    if (!service.servesHtml || origin === undefined || origin === null) continue;
    const directory = path.isAbsolute(service.cwd)
      ? service.cwd
      : path.join(workspaceRoot, service.cwd);
    roots.push(...rootsOf(origin, directory));
  }
  if (input.attachOrigin !== undefined) {
    roots.push(...rootsOf(input.attachOrigin, workspaceRoot));
  }
  const seen = new Set<string>();
  return roots.filter((root) => {
    const key = `${root.origin}\n${root.directory}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
