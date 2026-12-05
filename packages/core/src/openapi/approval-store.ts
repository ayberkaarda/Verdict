import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import type { DatabaseService } from '../db/database.js';
import { openapiApprovals } from '../db/schema.js';
import { normaliseOrigin } from '../network/origin-set.js';
import type { OpenApiApprovalMode } from './factory.js';
import { OPENAPI_MAX_OPERATIONS } from './limits.js';

// The approved OpenAPI operation set per project and service origin (SPEC §9.4). Attached and
// reused services run only approved operations; the runner reads the current approval before
// every execution, so withdrawing an operation stops its kept spec on the next run. Only GET
// operation keys are stored: nothing else is ever called.

export interface OpenApiApproval {
  readonly projectId: string;
  /** Normalised service origin. */
  readonly origin: string;
  /** Sorted, unique operation keys (`GET /items/{id}`). */
  readonly operations: readonly string[];
  readonly approvedAt: number;
}

const MAX_KEY_LENGTH = 2048;

function isGetKey(key: string): boolean {
  return key.length <= MAX_KEY_LENGTH && key.startsWith('GET /');
}

function normaliseKeys(operations: Iterable<string>): string[] {
  const keys = [...new Set([...operations].filter(isGetKey))].sort();
  if (keys.length > OPENAPI_MAX_OPERATIONS) {
    throw new RangeError(`At most ${String(OPENAPI_MAX_OPERATIONS)} operations can be approved`);
  }
  return keys;
}

function parseOperations(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string' && isGetKey(entry))
      : [];
  } catch {
    return [];
  }
}

type Row = typeof openapiApprovals.$inferSelect;

function fromRow(row: Row): OpenApiApproval {
  return {
    projectId: row.projectId,
    origin: row.origin,
    operations: parseOperations(row.operationsJson),
    approvedAt: row.approvedAt,
  };
}

export class OpenApiApprovalStore {
  private readonly db: DatabaseService;
  private readonly now: () => number;

  constructor(db: DatabaseService, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /** The stored approval, or `null` when the operation set was never reviewed. */
  get(projectId: string, origin: string): OpenApiApproval | null {
    const row = this.db.db
      .select()
      .from(openapiApprovals)
      .where(
        and(
          eq(openapiApprovals.projectId, projectId),
          eq(openapiApprovals.origin, normaliseOrigin(origin)),
        ),
      )
      .get();
    return row === undefined ? null : fromRow(row);
  }

  /** Replaces the approved set (an empty list approves nothing). Non-GET keys are dropped. */
  set(projectId: string, origin: string, operations: Iterable<string>): OpenApiApproval {
    const normalisedOrigin = normaliseOrigin(origin);
    const keys = normaliseKeys(operations);
    const approvedAt = this.now();
    const operationsJson = JSON.stringify(keys);
    this.db.db
      .insert(openapiApprovals)
      .values({ id: randomUUID(), projectId, origin: normalisedOrigin, operationsJson, approvedAt })
      .onConflictDoUpdate({
        target: [openapiApprovals.projectId, openapiApprovals.origin],
        set: { operationsJson, approvedAt },
      })
      .run();
    return { projectId, origin: normalisedOrigin, operations: keys, approvedAt };
  }

  /** Removes operations from the approved set; returns the new approval, or `null` if none. */
  withdraw(
    projectId: string,
    origin: string,
    operations: Iterable<string>,
  ): OpenApiApproval | null {
    return this.db.transaction(() => {
      const current = this.get(projectId, origin);
      if (current === null) return null;
      const removed = new Set(operations);
      return this.set(
        projectId,
        origin,
        current.operations.filter((key) => !removed.has(key)),
      );
    });
  }

  /** Forgets the approval; the next run asks again. Returns whether one existed. */
  clear(projectId: string, origin: string): boolean {
    const result = this.db.db
      .delete(openapiApprovals)
      .where(
        and(
          eq(openapiApprovals.projectId, projectId),
          eq(openapiApprovals.origin, normaliseOrigin(origin)),
        ),
      )
      .run();
    return result.changes > 0;
  }

  /** Every approval of a project, by origin. */
  list(projectId: string): OpenApiApproval[] {
    return this.db.db
      .select()
      .from(openapiApprovals)
      .where(eq(openapiApprovals.projectId, projectId))
      .orderBy(asc(openapiApprovals.origin))
      .all()
      .map(fromRow);
  }

  /** The approval mode for an attached or reused service: approved keys only (none if unset). */
  modeFor(projectId: string, origin: string): OpenApiApprovalMode {
    const approval = this.get(projectId, origin);
    return { kind: 'approved', operations: new Set(approval?.operations ?? []) };
  }
}
