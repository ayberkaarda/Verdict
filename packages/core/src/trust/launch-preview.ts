// The launch plan as the trust prompt shows it: every service with its working directory and the
// resolved command line (SPEC §4.8). Building it only reads the project and walks PATH; nothing is
// spawned.

import type { LaunchPreview } from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { verbTokens } from '../policy/command-policy.js';
import {
  resolvePackageManager,
  type ResolvedPackageManager,
} from '../policy/executable-resolver.js';
import type { PathPolicy } from '../policy/path-policy.js';
import { planLaunch } from '../project/launch-planner.js';
import { analyzeProject } from '../project/project-analyzer.js';

export interface LaunchPreviewOptions {
  readonly db?: DatabaseService;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

function launcherCommand(launcher: ResolvedPackageManager): string[] {
  switch (launcher.kind) {
    case 'executable':
      return [launcher.executable];
    case 'node-entry':
      return [launcher.node, launcher.entry];
    case 'cmd-shim':
      return [launcher.shimPath];
  }
}

function quote(token: string): string {
  return /\s/.test(token) ? `"${token}"` : token;
}

export async function buildLaunchPreview(
  paths: PathPolicy,
  options: LaunchPreviewOptions = {},
): Promise<LaunchPreview | null> {
  const analysis = await analyzeProject(paths.root, {
    readFile: (path) => paths.readFile(path),
    listDir: (path) => paths.listDir(path),
    ...(options.db === undefined ? {} : { db: options.db.db }),
  });
  const plan = planLaunch(analysis);
  if (plan.services.length === 0) return null;
  const services = await Promise.all(
    plan.services.map(async (service) => {
      let command: string;
      try {
        const launcher = await resolvePackageManager(service.command.pm, {
          workspaceRoot: paths.root,
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.platform === undefined ? {} : { platform: options.platform }),
        });
        command = [
          ...launcherCommand(launcher),
          ...verbTokens(service.command.verb, service.command.script),
        ]
          .map(quote)
          .join(' ');
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        command = `${service.command.pm} (not resolved: ${reason})`;
      }
      return { name: service.name, cwd: service.cwd, command };
    }),
  );
  return { services };
}
