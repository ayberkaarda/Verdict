// Values a trust or script prompt must not show (SPEC §11.1): every `.env*` file of the root and of
// each workspace package, read through `PathPolicy`. Script bodies stay raw for hashing and
// execution; only what a prompt displays is redacted with these.

import { join } from 'node:path';
import type { PathPolicy } from '../policy/path-policy.js';
import { readWorkspace } from '../project/workspace-detector.js';
import { loadDotEnvSecrets } from '../security/dotenv.js';

async function dotEnvFiles(
  paths: PathPolicy,
  directory: string,
): Promise<{ name: string; content: string }[]> {
  const absolute = join(paths.root, directory);
  let names: string[];
  try {
    names = await paths.listDir(absolute);
  } catch {
    return [];
  }
  const files: { name: string; content: string }[] = [];
  for (const name of names) {
    if (!name.startsWith('.env') || name === '.env.example') continue;
    try {
      files.push({ name, content: await paths.readFile(join(absolute, name)) });
    } catch {
      // Unreadable, outside the workspace or not a regular file: nothing to learn from it.
    }
  }
  return files;
}

/** `.env*` values of the root and every workspace package. */
export async function readWorkspaceSecrets(paths: PathPolicy): Promise<string[]> {
  const directories = new Set<string>(['']);
  try {
    const workspace = await readWorkspace(paths.root, paths);
    for (const directory of workspace.packages.keys()) directories.add(directory);
  } catch {
    // No readable manifest: the root's files are still read.
  }
  const files: { name: string; content: string }[] = [];
  for (const directory of [...directories].sort()) {
    files.push(...(await dotEnvFiles(paths, directory)));
  }
  return loadDotEnvSecrets(files);
}
