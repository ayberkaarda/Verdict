import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { defaultFiles } from './project-files.js';
import { readSnapshot } from './snapshot.js';
import type { ProjectFiles } from './types.js';

export function hashFiles(files: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256');
  for (const file of [...files.keys()].sort()) {
    // Encoding each pair gives filenames and contents unambiguous boundaries.
    hash.update(JSON.stringify([file, files.get(file)]));
  }
  return hash.digest('hex');
}

/** Hashes the discovery inputs in sorted project-relative path order. */
export async function computeFingerprint(root: string, deps: ProjectFiles = defaultFiles): Promise<string> {
  return hashFiles((await readSnapshot(resolve(root), deps)).files);
}
