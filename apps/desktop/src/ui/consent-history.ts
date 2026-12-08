import { type StoreApi, createStore } from 'zustand/vanilla';
import { errorMessage } from '../app/backend';
import { folderName } from '../engine/run-state';
import type {
  ConsentHistoryEntry,
  ConsentHistoryKind,
  McpApprovalAction,
  SystemBackend,
} from '../engine/system-backend';
import { runLabel, wallTime } from './format';

export type KindFilter = ConsentHistoryKind | 'all';

export const KIND_FILTERS: readonly { kind: KindFilter; label: string }[] = [
  { kind: 'all', label: 'All' },
  { kind: 'workspace_trust', label: 'Workspace trust' },
  { kind: 'cloud_consent', label: 'Cloud provider' },
  { kind: 'audit_consent', label: 'Dependency audit' },
  { kind: 'mcp_approval', label: 'MCP approval' },
  { kind: 'probe_authorisation', label: 'Probe authorisation' },
];

export const KIND_LABEL: Readonly<Record<ConsentHistoryKind, string>> = {
  workspace_trust: 'Workspace trust',
  cloud_consent: 'Cloud provider',
  audit_consent: 'Dependency audit',
  mcp_approval: 'MCP approval',
  probe_authorisation: 'Probe authorisation',
};

const ACTION_LABEL: Readonly<Record<McpApprovalAction, string>> = {
  managed_launch: 'managed launch',
  deep_run: 'Deep run',
  risky_script: 'risky script',
  reuse_listener: 'reuse running app',
};

export interface DecisionView {
  label: string;
  tone: 'passed' | 'neutral';
  glyph: 'check' | 'undo' | 'dash';
  /** Revocations carry a hairline so they read apart from declines. */
  outlined: boolean;
}

/** The decision chip: the word depends on what was decided about (DESIGN.md "Trust history"). */
export function decisionView(entry: ConsentHistoryEntry): DecisionView {
  if (entry.decision === 'revoked') {
    return { label: 'Revoked', tone: 'neutral', glyph: 'undo', outlined: true };
  }
  if (entry.decision === 'declined') {
    return { label: 'Declined', tone: 'neutral', glyph: 'dash', outlined: false };
  }
  const label =
    entry.kind === 'audit_consent'
      ? 'Allowed'
      : entry.kind === 'mcp_approval'
        ? 'Approved'
        : entry.kind === 'probe_authorisation'
          ? 'Authorised · 1 run'
          : 'Granted';
  return { label, tone: 'passed', glyph: 'check', outlined: false };
}

/** What the decision was about: the registry for an audit, else the folder, else the origin. */
export function targetOf(entry: ConsentHistoryEntry): string {
  if (entry.kind === 'audit_consent') {
    return entry.origin ?? entry.path ?? '';
  }
  return entry.path ?? entry.origin ?? '';
}

/** Where the decision was made, as far as the entry says: the MCP request or the run. */
export function whereOf(entry: ConsentHistoryEntry): string {
  if (entry.kind === 'mcp_approval' && entry.action !== null) {
    return `MCP · ${ACTION_LABEL[entry.action]}`;
  }
  const folder =
    entry.kind === 'audit_consent' && entry.path !== null ? folderName(entry.path) : null;
  if (entry.runId !== null) {
    return [`Run ${runLabel(entry.runId)}`, folder].filter(Boolean).join(' · ');
  }
  return folder ?? '–';
}

export interface HistoryRowView {
  id: string;
  time: string;
  kind: ConsentHistoryKind;
  kindLabel: string;
  decision: DecisionView;
  target: string;
  where: string;
}

export interface DayGroup {
  key: string;
  day: string;
  date: string;
  rows: HistoryRowView[];
}

const DAY_MS = 86_400_000;

function startOfDay(at: number): number {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** "Today", "Yesterday", then the weekday ("Thursday"). */
export function dayLabel(at: number, now: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY_MS);
  if (days <= 0) {
    return 'Today';
  }
  if (days === 1) {
    return 'Yesterday';
  }
  return new Date(at).toLocaleDateString('en-GB', { weekday: 'long' });
}

/** "8 Dec 2026". */
export function fullDate(at: number): string {
  return new Date(at).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/** Entries (newest first) grouped by local day, in order. */
export function groupByDay(entries: readonly ConsentHistoryEntry[], now: number): DayGroup[] {
  const groups: DayGroup[] = [];
  for (const entry of entries) {
    const key = String(startOfDay(entry.at));
    let group = groups.at(-1);
    if (group?.key !== key) {
      group = { key, day: dayLabel(entry.at, now), date: fullDate(entry.at), rows: [] };
      groups.push(group);
    }
    group.rows.push({
      id: entry.id,
      time: wallTime(entry.at),
      kind: entry.kind,
      kindLabel: KIND_LABEL[entry.kind],
      decision: decisionView(entry),
      target: targetOf(entry),
      where: whereOf(entry),
    });
  }
  return groups;
}

/** Counts per filter, known only once every entry has been read. */
export type KindCounts = Readonly<Record<KindFilter, number>>;

export function countKinds(entries: readonly ConsentHistoryEntry[]): KindCounts {
  const counts: Record<KindFilter, number> = {
    all: entries.length,
    workspace_trust: 0,
    cloud_consent: 0,
    audit_consent: 0,
    mcp_approval: 0,
    probe_authorisation: 0,
  };
  for (const entry of entries) {
    counts[entry.kind] += 1;
  }
  return counts;
}

/** Appends a page, dropping entries already listed (a page boundary seen twice). */
export function appendPage(
  entries: readonly ConsentHistoryEntry[],
  page: readonly ConsentHistoryEntry[],
): ConsentHistoryEntry[] {
  const seen = new Set(entries.map((entry) => entry.id));
  return [...entries, ...page.filter((entry) => !seen.has(entry.id))];
}

export interface ConsentHistoryListState {
  kind: KindFilter;
  entries: ConsentHistoryEntry[];
  nextCursor: string | null;
  status: 'loading' | 'ready' | 'more' | 'error';
  error: string | null;
  /** Per-kind counts from the last complete read of every entry; `null` until then. */
  counts: KindCounts | null;
  /** Oldest entry of a complete read, for "N entries since …". */
  since: number | null;
  setKind: (kind: KindFilter) => Promise<void>;
  loadMore: () => Promise<void>;
  reload: () => Promise<void>;
}

export const CONSENT_PAGE_SIZE = 50;

/**
 * The Settings › Trust and consent list: newest first, one kind or all, paged by the engine's
 * cursor. A reply for an older filter is dropped.
 */
export function createConsentHistoryList(
  backend: SystemBackend,
  pageSize = CONSENT_PAGE_SIZE,
): StoreApi<ConsentHistoryListState> {
  let generation = 0;
  return createStore<ConsentHistoryListState>()((set, get) => {
    const load = async (kind: KindFilter, cursor: string | null) => {
      const mine = cursor === null ? ++generation : generation;
      set(
        cursor === null
          ? {
              kind,
              status: 'loading',
              error: null,
              ...(kind === get().kind ? {} : { entries: [], nextCursor: null }),
            }
          : { status: 'more', error: null },
      );
      try {
        const page = await backend.listConsentHistory({
          limit: pageSize,
          ...(kind === 'all' ? {} : { kind }),
          ...(cursor === null ? {} : { cursor }),
        });
        if (mine !== generation || get().kind !== kind) {
          return;
        }
        const entries = cursor === null ? page.entries : appendPage(get().entries, page.entries);
        const complete = kind === 'all' && page.nextCursor === null;
        set({
          entries,
          nextCursor: page.nextCursor,
          status: 'ready',
          ...(complete ? { counts: countKinds(entries), since: entries.at(-1)?.at ?? null } : {}),
        });
      } catch (error) {
        if (mine === generation) {
          set({ status: 'error', error: errorMessage(error) });
        }
      }
    };
    return {
      kind: 'all',
      entries: [],
      nextCursor: null,
      status: 'loading',
      error: null,
      counts: null,
      since: null,
      setKind(kind) {
        return load(kind, null);
      },
      loadMore() {
        const { nextCursor, kind, status } = get();
        if (nextCursor === null || status === 'more' || status === 'loading') {
          return Promise.resolve();
        }
        return load(kind, nextCursor);
      },
      reload() {
        return load(get().kind, null);
      },
    };
  });
}

/** The line beside the title. */
export function historySummary(state: {
  kind: KindFilter;
  entries: readonly ConsentHistoryEntry[];
  nextCursor: string | null;
  counts: KindCounts | null;
  since: number | null;
}): string {
  const { kind, entries, nextCursor, counts, since } = state;
  if (counts !== null && counts.all === 0) {
    return 'No entries';
  }
  const shown = `${String(entries.length)} ${entries.length === 1 ? 'entry' : 'entries'}`;
  if (kind === 'all' && nextCursor === null && since !== null) {
    return `${shown} since ${fullDate(since)}`;
  }
  if (kind !== 'all' && counts !== null && nextCursor === null) {
    return `${String(entries.length)} of ${String(counts.all)} entries`;
  }
  return nextCursor === null ? shown : `${shown} shown · more below`;
}
