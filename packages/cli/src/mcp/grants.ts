// Where the MCP server's grants come from (SPEC §4.8): the launch configuration
// (`--root`, `--origin`) or, when no root was given at launch, the client's configured roots.
// Tool arguments never add to them.
import { fileURLToPath } from 'node:url';
import { canonicalGrantRoots, grantOrigin, type GrantSet } from '@verdict/core';

export interface LaunchGrants {
  /** Canonical `--root` folders. */
  readonly roots: readonly string[];
  /** Normalised `--origin` origins. */
  readonly origins: readonly string[];
}

/** Validates and canonicalises the launch grants; returns a usage error for a bad value. */
export async function resolveLaunchGrants(
  roots: readonly string[],
  origins: readonly string[],
): Promise<LaunchGrants | { readonly error: string }> {
  const resolved = await canonicalGrantRoots(roots);
  const [missing] = resolved.rejected;
  if (missing !== undefined) return { error: `--root ${missing}: not an existing folder` };
  const normalised: string[] = [];
  for (const value of origins) {
    const origin = grantOrigin(value);
    // Fixed text: a value with credentials or a query must not be echoed back.
    if (origin === null)
      return { error: '--origin takes a plain http(s) origin such as http://localhost:3000' };
    if (!normalised.includes(origin)) normalised.push(origin);
  }
  return { roots: resolved.roots, origins: normalised };
}

/** Canonical folders of the client's `file://` roots; anything else grants nothing. */
export async function clientRootFolders(uris: readonly string[]): Promise<string[]> {
  const paths: string[] = [];
  for (const uri of uris) {
    if (!uri.startsWith('file:')) continue;
    try {
      paths.push(fileURLToPath(uri));
    } catch {
      // Not a local file URL (for example a remote host): no grant.
    }
  }
  return (await canonicalGrantRoots(paths)).roots;
}

/**
 * Host-configured roots and origins. The server also requires a workspace trust record for each
 * project it opens or exposes source evidence for.
 */
export function effectiveGrants(launch: LaunchGrants, clientRoots: readonly string[]): GrantSet {
  return {
    roots: launch.roots.length > 0 ? launch.roots : clientRoots,
    origins: launch.origins,
  };
}
