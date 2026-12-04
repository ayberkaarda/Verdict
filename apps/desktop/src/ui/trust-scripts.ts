import type { WorkspaceScript, WorkspaceTrustStatus } from '../engine/run-events';

export interface TrustScriptRow extends WorkspaceScript {
  /** New or different since the folder was last trusted. */
  highlight: boolean;
}

export interface TrustScriptGroup {
  /** Package directory relative to the root; `''` is the root package. */
  package: string;
  label: string;
  scripts: TrustScriptRow[];
}

export interface TrustScriptView {
  /**
   * `all`: scripts changed since the grant, so every current script is listed for review.
   * `flagged`: only scripts with highlighted markers.
   */
  kind: 'all' | 'flagged';
  groups: TrustScriptGroup[];
  /** Scripts marked as changed; `null` when the engine had no previous scripts to compare. */
  changedCount: number | null;
  /** Scripts the previous grant covered that are gone. */
  removed: { package: string; name: string }[];
}

export function packageLabel(pkg: string): string {
  return pkg === '' ? 'Root package' : pkg;
}

function group(scripts: readonly TrustScriptRow[]): TrustScriptGroup[] {
  const groups = new Map<string, TrustScriptGroup>();
  for (const script of scripts) {
    const existing = groups.get(script.package);
    if (existing === undefined) {
      groups.set(script.package, {
        package: script.package,
        label: packageLabel(script.package),
        scripts: [script],
      });
    } else {
      existing.scripts.push(script);
    }
  }
  return [...groups.values()];
}

/**
 * What the trust dialog lists. When scripts changed since the grant an ordinary `dev` script can
 * be the change, so every current script is shown, grouped by package, with the changed ones
 * highlighted; otherwise only scripts with highlighted markers are.
 */
export function trustScriptView(status: WorkspaceTrustStatus): TrustScriptView {
  if (status.state === 'changed' && status.scriptsChanged) {
    const compared =
      status.removedScripts !== undefined ||
      status.scripts.some((script) => script.changed !== undefined);
    const rows = status.scripts.map((script) => ({
      ...script,
      highlight: script.changed === true,
    }));
    return {
      kind: 'all',
      groups: group(rows),
      changedCount: compared ? rows.filter((row) => row.highlight).length : null,
      removed: status.removedScripts ?? [],
    };
  }
  const flagged = status.scripts
    .filter((script) => script.markers.length > 0)
    .map((script) => ({ ...script, highlight: false }));
  return { kind: 'flagged', groups: group(flagged), changedCount: null, removed: [] };
}
