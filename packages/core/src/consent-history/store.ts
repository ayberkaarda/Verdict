import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  ConsentHistoryEntrySchema,
  contract,
  type ConsentHistoryEntry,
  type MethodHandlers,
} from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { consentHistory } from '../db/schema.js';
import { destinationOrigin } from '../network/origin-set.js';

export interface ConsentHistoryInput {
  readonly kind: ConsentHistoryEntry['kind'];
  readonly decision: ConsentHistoryEntry['decision'];
  /** Canonical project folder, when the decision applies to one. */
  readonly path?: string | null | undefined;
  readonly origin?: string | null | undefined;
  readonly action?: ConsentHistoryEntry['action'] | undefined;
  readonly runId?: string | null | undefined;
  readonly at?: number | undefined;
}

export type ConsentHistoryHandlers = Pick<Required<MethodHandlers>, 'engine.consentHistory.list'>;
type ListHandler = ConsentHistoryHandlers['engine.consentHistory.list'];

export type ConsentHistoryListParams = Omit<Parameters<ListHandler>[0], 'limit'> & {
  readonly limit?: number;
};
export type ConsentHistoryListResult = Awaited<ReturnType<ListHandler>>;

/** Appends decision metadata on the caller's connection, including inside an open transaction. */
export function recordConsent(
  db: DatabaseService,
  entry: ConsentHistoryInput,
): ConsentHistoryEntry {
  const row = ConsentHistoryEntrySchema.parse({
    id: randomUUID(),
    at: entry.at ?? Date.now(),
    kind: entry.kind,
    decision: entry.decision,
    path: entry.path ?? null,
    origin:
      entry.origin === undefined || entry.origin === null ? null : destinationOrigin(entry.origin),
    action: entry.action ?? null,
    runId: entry.runId ?? null,
  });
  db.db.insert(consentHistory).values(row).run();
  return row;
}

export function listConsentHistory(
  db: DatabaseService,
  params: ConsentHistoryListParams = {},
): ConsentHistoryListResult {
  const { kind, limit, cursor } = contract['engine.consentHistory.list'].params.parse(params);
  const [at, id] = cursor?.split(':') ?? [];
  const before =
    at === undefined || id === undefined
      ? undefined
      : sql`(${consentHistory.at}, ${consentHistory.id}) < (${BigInt(at)}, ${id})`;

  const entries = db.db
    .select()
    .from(consentHistory)
    .where(and(kind === undefined ? undefined : eq(consentHistory.kind, kind), before))
    .orderBy(desc(consentHistory.at), desc(consentHistory.id))
    .limit(limit + 1)
    .all();

  const last = entries.length > limit ? entries[limit - 1] : undefined;
  if (last === undefined) return { entries, nextCursor: null };
  return { entries: entries.slice(0, limit), nextCursor: `${String(last.at)}:${last.id}` };
}

export function createConsentHistoryHandlers(db: DatabaseService): ConsentHistoryHandlers {
  return {
    'engine.consentHistory.list': (params) => Promise.resolve(listConsentHistory(db, params)),
  };
}
