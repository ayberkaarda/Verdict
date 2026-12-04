// Workspace trust (SPEC §4.8), persisted per canonical path in `workspace_trust`. A folder is
// trusted only while its scripts and lockfile still hash to the values recorded at the grant, so a
// changed folder is asked about again before the next install or launch. Untrusted folders remain
// usable in attach mode and for read-only analysis.

import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { LaunchPreview, WorkspaceTrustState, WorkspaceTrustStatus } from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { workspaceTrust } from '../db/schema.js';
import type { WorkspaceTrustCheck } from '../policy/command-policy.js';
import { PathPolicy } from '../policy/path-policy.js';
import { readWorkspaceSnapshot, type WorkspaceSnapshot } from './workspace-snapshot.js';

export type WorkspaceTrustRecord = typeof workspaceTrust.$inferSelect;

export interface TrustInspection {
  readonly snapshot: WorkspaceSnapshot;
  readonly state: WorkspaceTrustState;
  readonly record: WorkspaceTrustRecord | undefined;
  readonly scriptsChanged: boolean;
  readonly lockfileChanged: boolean;
}

export interface TrustStatusOptions {
  /** Applied to script bodies before they leave the engine (SPEC §11.1). */
  readonly redact?: (text: string) => string;
  /** Builds the launch plan with resolved commands for the prompt; failures yield `null`. */
  readonly preview?: (paths: PathPolicy) => Promise<LaunchPreview | null>;
}

/** The folder changed between the prompt and the grant: the prompt has to be shown again. */
export class TrustChangedError extends Error {
  override readonly name = 'TrustChangedError';
  readonly code = 'workspace_changed';
}

export class WorkspaceTrustStore implements WorkspaceTrustCheck {
  private readonly db: DatabaseService;
  private readonly now: () => number;

  constructor(db: DatabaseService, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** Reads the folder and compares it with the active grant. */
  async inspect(root: string | PathPolicy): Promise<TrustInspection> {
    const paths = typeof root === 'string' ? await PathPolicy.create(root) : root;
    const snapshot = await readWorkspaceSnapshot(paths);
    const record = this.activeRecord(snapshot.canonicalPath);
    if (record === undefined) {
      return {
        snapshot,
        state: 'untrusted',
        record,
        scriptsChanged: false,
        lockfileChanged: false,
      };
    }
    const scriptsChanged = record.scriptsHash !== snapshot.scriptsHash;
    const lockfileChanged = record.lockfileHash !== snapshot.lockfileHash;
    const state = scriptsChanged || lockfileChanged ? 'changed' : 'trusted';
    return { snapshot, state, record, scriptsChanged, lockfileChanged };
  }

  /** The status shown by the trust prompt. */
  async status(root: string, options: TrustStatusOptions = {}): Promise<WorkspaceTrustStatus> {
    const paths = await PathPolicy.create(root);
    const inspection = await this.inspect(paths);
    let launchPlan: LaunchPreview | null = null;
    if (options.preview !== undefined) {
      launchPlan = await options.preview(paths).catch(() => null);
    }
    return toStatus(inspection, options.redact ?? ((text) => text), launchPlan);
  }

  /**
   * Records trust for the folder as it is now. With `expected`, the grant is refused when the folder
   * no longer matches what the user was shown.
   */
  async grant(
    root: string,
    expected?: { readonly scriptsHash: string; readonly lockfileHash: string | null },
  ): Promise<TrustInspection> {
    const paths = await PathPolicy.create(root);
    const { snapshot } = await this.inspect(paths);
    if (
      expected !== undefined &&
      (expected.scriptsHash !== snapshot.scriptsHash ||
        expected.lockfileHash !== snapshot.lockfileHash)
    ) {
      throw new TrustChangedError(
        'the folder changed since its trust prompt was shown; review it again',
      );
    }
    const now = this.now();
    this.db.transaction((tx) => {
      tx.update(workspaceTrust)
        .set({ revokedAt: now })
        .where(
          and(
            eq(workspaceTrust.canonicalPath, snapshot.canonicalPath),
            isNull(workspaceTrust.revokedAt),
          ),
        )
        .run();
      tx.insert(workspaceTrust)
        .values({
          id: randomUUID(),
          canonicalPath: snapshot.canonicalPath,
          scriptsHash: snapshot.scriptsHash,
          lockfileHash: snapshot.lockfileHash,
          trustedAt: now,
          revokedAt: null,
        })
        .run();
    });
    return this.inspect(paths);
  }

  /** Revokes every active grant for the folder. Returns whether one existed. */
  async revoke(root: string): Promise<boolean> {
    const paths = await PathPolicy.create(root);
    const result = this.db.db
      .update(workspaceTrust)
      .set({ revokedAt: this.now() })
      .where(and(eq(workspaceTrust.canonicalPath, paths.root), isNull(workspaceTrust.revokedAt)))
      .run();
    return result.changes > 0;
  }

  /** CommandPolicy's check: trusted and unchanged since the grant. */
  async isTrusted(canonicalRoot: string): Promise<boolean> {
    try {
      return (await this.inspect(canonicalRoot)).state === 'trusted';
    } catch {
      return false;
    }
  }

  private activeRecord(canonicalPath: string): WorkspaceTrustRecord | undefined {
    return this.db.db
      .select()
      .from(workspaceTrust)
      .where(and(eq(workspaceTrust.canonicalPath, canonicalPath), isNull(workspaceTrust.revokedAt)))
      .orderBy(desc(workspaceTrust.trustedAt))
      .get();
  }
}

export function toStatus(
  inspection: TrustInspection,
  redact: (text: string) => string,
  launchPlan: LaunchPreview | null,
): WorkspaceTrustStatus {
  const { snapshot, record } = inspection;
  return {
    canonicalPath: snapshot.canonicalPath,
    state: inspection.state,
    scriptsHash: snapshot.scriptsHash,
    lockfileHash: snapshot.lockfileHash,
    scriptsChanged: inspection.scriptsChanged,
    lockfileChanged: inspection.lockfileChanged,
    trustedAt: inspection.state === 'trusted' ? (record?.trustedAt ?? null) : null,
    scripts: snapshot.scripts.map((script) => ({ ...script, body: redact(script.body) })),
    launchPlan,
  };
}
