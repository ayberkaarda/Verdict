// What a workspace-trust grant covers (SPEC §4.8): the `package.json` scripts of the root and every
// workspace package, and the lockfile. A grant records their hashes; when either changes, the
// folder has to be confirmed again before the next install or launch.

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { WorkspaceScript } from '@verdict/shared';
import { scriptRiskMarkers } from '../policy/command-policy.js';
import type { PathPolicy } from '../policy/path-policy.js';
import { lockfiles, readWorkspace } from '../project/workspace-detector.js';

/** Lockfiles can be large; they are only hashed. */
const MAX_LOCKFILE_BYTES = 256 * 1024 * 1024;

export interface WorkspaceSnapshot {
  /** Canonical workspace root. */
  readonly canonicalPath: string;
  /** Scripts in a stable order (package directory, then name). Bodies are not redacted. */
  readonly scripts: readonly WorkspaceScript[];
  readonly scriptsHash: string;
  /** Null when the folder has no lockfile. */
  readonly lockfileHash: string | null;
}

/** A lockfile is present but cannot be read as a regular file inside the workspace. */
export class LockfileUnverifiableError extends Error {
  override readonly name = 'LockfileUnverifiableError';
  readonly code = 'lockfile_unverifiable';

  constructor(lockfile: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`the lockfile ${lockfile} cannot be verified inside the workspace: ${reason}`, { cause });
  }
}

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Hash of the scripts; independent of key order in the manifests. */
export function hashScripts(scripts: readonly WorkspaceScript[]): string {
  const canonical = [...scripts]
    .map(({ package: pkg, name, body }) => [pkg, name, body] as const)
    .sort(([pa, na], [pb, nb]) => (pa === pb ? compare(na, nb) : compare(pa, pb)));
  return `sha256:${sha256(JSON.stringify(canonical))}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Reads the scripts and lockfile through `PathPolicy` (read-only, allowed for untrusted folders). */
export async function readWorkspaceSnapshot(paths: PathPolicy): Promise<WorkspaceSnapshot> {
  const root = paths.root;
  const workspace = await readWorkspace(root, paths);
  const scripts: WorkspaceScript[] = [];
  const directories = [...workspace.packages.keys()].sort(compare);
  for (const directory of directories) {
    const manifest = workspace.packages.get(directory);
    if (manifest === undefined) continue;
    for (const name of [...manifest.scripts.keys()].sort(compare)) {
      const body = manifest.scripts.get(name) ?? '';
      scripts.push({ package: directory, name, body, markers: scriptRiskMarkers(body) });
    }
  }

  // Lockfiles are looked up by name among every root entry, links included: `listDir` leaves links
  // out, and a linked lockfile must not look absent. `readBytes` follows the link only to a regular
  // file inside the workspace; a present lockfile that cannot be read that way refuses the snapshot.
  const rootEntries = new Map((await paths.readDir(root)).map((entry) => [entry.name, entry.kind]));
  const lockParts: string[] = [];
  for (const name of [...lockfiles.keys()].sort(compare)) {
    const kind = rootEntries.get(name);
    if (kind === undefined) continue;
    let bytes: Buffer;
    try {
      if (kind !== 'file' && kind !== 'symlink') throw new Error('it is not a regular file');
      bytes = await paths.readBytes(join(root, name), { maxBytes: MAX_LOCKFILE_BYTES });
    } catch (error) {
      throw new LockfileUnverifiableError(name, error);
    }
    lockParts.push(`${name}:${sha256(bytes)}`);
  }

  return {
    canonicalPath: root,
    scripts,
    scriptsHash: hashScripts(scripts),
    lockfileHash: lockParts.length === 0 ? null : `sha256:${sha256(lockParts.join('\n'))}`,
  };
}
