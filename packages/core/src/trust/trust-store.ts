// Workspace trust (SPEC §4.8), persisted per canonical path in `workspace_trust`. A folder is
// trusted only while its scripts and lockfile still hash to the values recorded at the grant, so a
// changed folder is asked about again before the next install or launch. Untrusted folders remain
// usable in attach mode and for read-only analysis.

import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { LaunchPreview, WorkspaceTrustState, WorkspaceTrustStatus } from '@verdict/shared';
import { DbSettingsStore } from '../ai/profiles/settings-store.js';
import { recordConsent, recordConsentSafely } from '../consent-history/index.js';
import type { DatabaseService } from '../db/database.js';
import { settings, workspaceTrust } from '../db/schema.js';
import type { WorkspaceTrustCheck } from '../policy/command-policy.js';
import { PathPolicy } from '../policy/path-policy.js';
import { AuditConsentStore } from '../scanner/audit/consent.js';
import { readWorkspaceSnapshot, type WorkspaceSnapshot } from './workspace-snapshot.js';

export type WorkspaceTrustRecord = typeof workspaceTrust.$inferSelect;

export interface TrustInspection {
  readonly snapshot: WorkspaceSnapshot;
  readonly state: WorkspaceTrustState;
  readonly record: WorkspaceTrustRecord | undefined;
  readonly scriptsChanged: boolean;
  readonly lockfileChanged: boolean;
  /**
   * Digest of each script body the active grant covered, keyed by {@link scriptKey}. Undefined
   * without a grant, or for a grant recorded before the per-script comparison existed.
   */
  readonly grantedScripts?: ReadonlyMap<string, string> | undefined;
}

/** `settings` key under which a grant's per-script digests are kept. */
const SCRIPT_DIGESTS_PREFIX = 'workspaceTrust.scriptDigests:';

interface StoredScriptDigests {
  readonly recordId: string;
  /** `[package, name, sha256 of the body]`. */
  readonly scripts: readonly (readonly [string, string, string])[];
}

/** Identity of a script across snapshots. */
export function scriptKey(script: { readonly package: string; readonly name: string }): string {
  return JSON.stringify([script.package, script.name]);
}

function bodyDigest(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

function isStoredDigests(value: unknown): value is StoredScriptDigests {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['recordId'] === 'string' &&
    Array.isArray(record['scripts']) &&
    record['scripts'].every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 3 &&
        entry.every((part) => typeof part === 'string'),
    )
  );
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
    const grantedScripts = this.grantedScripts(snapshot.canonicalPath, record.id);
    return {
      snapshot,
      state,
      record,
      scriptsChanged,
      lockfileChanged,
      ...(grantedScripts === undefined ? {} : { grantedScripts }),
    };
  }

  /** The status shown by the trust prompt. */
  async status(
    root: string | PathPolicy,
    options: TrustStatusOptions = {},
  ): Promise<WorkspaceTrustStatus> {
    const paths = typeof root === 'string' ? await PathPolicy.create(root) : root;
    const inspection = await this.inspect(paths);
    let launchPlan: LaunchPreview | null = null;
    if (options.preview !== undefined) {
      launchPlan = await options.preview(paths).catch(() => null);
    }
    return toStatus(inspection, options.redact ?? ((text) => text), launchPlan);
  }

  /**
   * Records trust for the folder as it is now. With `expected`, the grant is refused when the folder
   * no longer matches what the user was shown: its hashes and, when given, its canonical path.
   */
  async grant(
    root: string,
    expected?: {
      readonly scriptsHash: string;
      readonly lockfileHash: string | null;
      readonly canonicalPath?: string | undefined;
    },
  ): Promise<TrustInspection> {
    const paths = await PathPolicy.create(root);
    const { snapshot } = await this.inspect(paths);
    if (
      expected !== undefined &&
      (expected.scriptsHash !== snapshot.scriptsHash ||
        expected.lockfileHash !== snapshot.lockfileHash ||
        (expected.canonicalPath !== undefined && expected.canonicalPath !== snapshot.canonicalPath))
    ) {
      throw new TrustChangedError(
        'the folder changed since its trust prompt was shown; review it again',
      );
    }
    const now = this.now();
    const id = randomUUID();
    const digests: StoredScriptDigests = {
      recordId: id,
      scripts: snapshot.scripts.map(
        (script) => [script.package, script.name, bodyDigest(script.body)] as const,
      ),
    };
    this.db.transaction((tx) => {
      const previous = tx
        .select()
        .from(workspaceTrust)
        .where(
          and(
            eq(workspaceTrust.canonicalPath, snapshot.canonicalPath),
            isNull(workspaceTrust.revokedAt),
          ),
        )
        .orderBy(desc(workspaceTrust.trustedAt))
        .get();
      // A stored audit consent belongs to the project that was trusted at this path: a re-grant
      // whose scripts and lockfile both changed is most likely another project placed at the same
      // path, and the consent does not carry over. (Revoking trust drops it as well.)
      if (
        previous !== undefined &&
        previous.scriptsHash !== snapshot.scriptsHash &&
        previous.lockfileHash !== snapshot.lockfileHash
      ) {
        new AuditConsentStore(new DbSettingsStore(this.db)).revoke(snapshot.canonicalPath);
      }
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
          id,
          canonicalPath: snapshot.canonicalPath,
          scriptsHash: snapshot.scriptsHash,
          lockfileHash: snapshot.lockfileHash,
          trustedAt: now,
          revokedAt: null,
        })
        .run();
      const key = SCRIPT_DIGESTS_PREFIX + snapshot.canonicalPath;
      const valueJson = JSON.stringify(digests);
      tx.insert(settings)
        .values({ key, valueJson })
        .onConflictDoUpdate({ target: settings.key, set: { valueJson } })
        .run();
      recordConsent(this.db, {
        kind: 'workspace_trust',
        decision: 'granted',
        path: snapshot.canonicalPath,
        at: now,
      });
    });
    return this.inspect(paths);
  }

  /** Revokes every active grant for the folder. Returns whether one existed. */
  async revoke(root: string): Promise<boolean> {
    const paths = await PathPolicy.create(root);
    return this.db.transaction((tx) => {
      const now = this.now();
      const result = tx
        .update(workspaceTrust)
        .set({ revokedAt: now })
        .where(and(eq(workspaceTrust.canonicalPath, paths.root), isNull(workspaceTrust.revokedAt)))
        .run();
      tx.delete(settings)
        .where(eq(settings.key, SCRIPT_DIGESTS_PREFIX + paths.root))
        .run();
      // The settings store uses the same connection and participates in this transaction.
      new AuditConsentStore(new DbSettingsStore(this.db)).revoke(paths.root);
      if (result.changes === 0) return false;
      // A revocation stands even if its history entry cannot be written (fail closed).
      recordConsentSafely(this.db, {
        kind: 'workspace_trust',
        decision: 'revoked',
        path: paths.root,
        at: now,
      });
      return true;
    });
  }

  /** CommandPolicy's check: trusted and unchanged since the grant. */
  async isTrusted(canonicalRoot: string): Promise<boolean> {
    try {
      return (await this.inspect(canonicalRoot)).state === 'trusted';
    } catch {
      return false;
    }
  }

  private grantedScripts(
    canonicalPath: string,
    recordId: string,
  ): ReadonlyMap<string, string> | undefined {
    const row = this.db.db
      .select({ value: settings.valueJson })
      .from(settings)
      .where(eq(settings.key, SCRIPT_DIGESTS_PREFIX + canonicalPath))
      .get();
    if (row === undefined) return undefined;
    let stored: unknown;
    try {
      stored = JSON.parse(row.value);
    } catch {
      return undefined;
    }
    if (!isStoredDigests(stored) || stored.recordId !== recordId) return undefined;
    return new Map(
      stored.scripts.map(([pkg, name, digest]) => [scriptKey({ package: pkg, name }), digest]),
    );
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
  const { snapshot, record, grantedScripts } = inspection;
  const scripts = snapshot.scripts.map((script) => {
    const shown = { ...script, body: redact(script.body) };
    if (grantedScripts === undefined) return shown;
    return { ...shown, changed: grantedScripts.get(scriptKey(script)) !== bodyDigest(script.body) };
  });
  const current = new Set(snapshot.scripts.map(scriptKey));
  const removedScripts =
    grantedScripts === undefined
      ? undefined
      : [...grantedScripts.keys()]
          .filter((key) => !current.has(key))
          .map((key) => {
            const [pkg, name] = JSON.parse(key) as [string, string];
            return { package: pkg, name };
          });
  return {
    canonicalPath: snapshot.canonicalPath,
    state: inspection.state,
    scriptsHash: snapshot.scriptsHash,
    lockfileHash: snapshot.lockfileHash,
    scriptsChanged: inspection.scriptsChanged,
    lockfileChanged: inspection.lockfileChanged,
    trustedAt: inspection.state === 'trusted' ? (record?.trustedAt ?? null) : null,
    scripts,
    launchPlan,
    ...(removedScripts === undefined ? {} : { removedScripts }),
  };
}
