// Values a trust or script prompt must not show (SPEC §11.1): every `.env*` file of the root and of
// each workspace package, read through `PathPolicy`. Script bodies stay raw for hashing and
// execution; only what a prompt displays is redacted with these.

import { join } from 'node:path';
import type { PathPolicy } from '../policy/path-policy.js';
import { readWorkspace } from '../project/workspace-detector.js';
import { loadDotEnvSecrets } from '../security/dotenv.js';

/**
 * Values of the `.env*` files (except `.env.example`) in the given directories, in a stable
 * order. Every value is kept: a value left out would reach events and prompts unredacted.
 */
export async function readProjectDotEnvSecrets(
  paths: PathPolicy,
  directories: readonly string[],
): Promise<string[]> {
  const values = new Set<string>();
  for (const directory of directories) {
    const absolute = join(paths.root, directory);
    let names: string[];
    try {
      names = await paths.listDir(absolute);
    } catch {
      continue;
    }
    for (const name of [...names].sort()) {
      if (!name.startsWith('.env') || name === '.env.example') continue;
      try {
        const content = await paths.readFile(join(absolute, name));
        for (const value of loadDotEnvSecrets([{ name, content }])) values.add(value);
      } catch {
        // Unreadable, outside the workspace or not a regular file.
      }
    }
  }
  return [...values];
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
  return readProjectDotEnvSecrets(paths, [...directories].sort());
}
