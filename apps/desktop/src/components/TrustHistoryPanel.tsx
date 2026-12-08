import { useEffect, useId, useState } from 'react';
import { useStore } from 'zustand';
import type { ConsentHistoryKind } from '../engine/system-backend';
import { systemBackend } from '../engine/system-backend';
import { prefersReducedMotion } from '../motion/reduced-motion';
import { ViewTransition } from '../motion/ViewTransition';
import {
  type ConsentHistoryListState,
  type DayGroup,
  type DecisionView,
  KIND_FILTERS,
  type KindCounts,
  type KindFilter,
  createConsentHistoryList,
  groupByDay,
  historySummary,
} from '../ui/consent-history';
import { useNow } from '../ui/use-now';
import { Button } from './Button';
import {
  CheckIcon,
  CloudIcon,
  CrosshairIcon,
  DashIcon,
  FolderIcon,
  InfoIcon,
  LockIcon,
  PackageIcon,
  PlugIcon,
  ShieldIcon,
  UndoIcon,
} from './icons';

const KIND_ICON: Readonly<Record<ConsentHistoryKind, typeof FolderIcon>> = {
  workspace_trust: FolderIcon,
  cloud_consent: CloudIcon,
  audit_consent: PackageIcon,
  mcp_approval: PlugIcon,
  probe_authorisation: CrosshairIcon,
};

const GLYPH = { check: CheckIcon, undo: UndoIcon, dash: DashIcon } as const;

const COLUMNS = 'grid grid-cols-[84px_176px_164px_minmax(0,1fr)_160px] gap-x-4';

export function DecisionChip({ view }: { view: DecisionView }) {
  const Glyph = GLYPH[view.glyph];
  return (
    <span
      className={`inline-flex h-[22px] items-center gap-[5px] rounded-chip border pr-2 pl-1.5 text-small font-semibold whitespace-nowrap ${
        view.tone === 'passed'
          ? 'border-transparent bg-passed/14 text-passed'
          : `bg-bg-3 text-text-2 ${view.outlined ? 'border-line-2' : 'border-transparent'}`
      }`}
    >
      <Glyph className="size-3" strokeWidth={2.4} />
      {view.label}
    </span>
  );
}

/** The grouped table of decisions (static, so it renders without the engine in tests). */
export function TrustHistoryTable({ groups }: { groups: readonly DayGroup[] }) {
  return (
    <div className="overflow-x-auto">
      <div role="table" aria-label="Trust and consent decisions" className="min-w-[860px]">
        <div
          role="row"
          className={`${COLUMNS} border-t border-line bg-bg-0 px-[18px] py-2 text-label font-semibold tracking-[0.06em] text-text-3 uppercase`}
        >
          <span role="columnheader">Time</span>
          <span role="columnheader">Kind</span>
          <span role="columnheader">Decision</span>
          <span role="columnheader">Target</span>
          <span role="columnheader">Where</span>
        </div>
        {groups.map((group) => (
          <div role="rowgroup" key={group.key}>
            <div
              role="row"
              className="flex items-baseline gap-2 border-t border-line px-[18px] pt-3 pb-1.5"
            >
              <span role="rowheader" className="text-small font-semibold text-text">
                {group.day}
              </span>
              <span className="text-small text-text-3">{group.date}</span>
            </div>
            {group.rows.map((row) => {
              const Glyph = KIND_ICON[row.kind];
              return (
                <div
                  role="row"
                  key={row.id}
                  className={`${COLUMNS} items-center px-[18px] py-[7px]`}
                  data-testid="consent-row"
                  data-kind={row.kind}
                >
                  <span role="cell" className="font-mono text-mono text-text-2 tabular-nums">
                    {row.time}
                  </span>
                  <span role="cell" className="inline-flex min-w-0 items-center gap-2 text-text">
                    <Glyph className="size-3.5 shrink-0 text-text-3" />
                    <span className="truncate">{row.kindLabel}</span>
                  </span>
                  <span role="cell">
                    <DecisionChip view={row.decision} />
                  </span>
                  <span role="cell" className="min-w-0 font-mono text-mono break-all text-text">
                    {row.target}
                  </span>
                  <span role="cell" className="truncate text-small text-text-3" title={row.where}>
                    {row.where}
                  </span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

export function TrustHistoryEmpty({
  filtered,
  onShowAll,
}: {
  filtered: boolean;
  onShowAll: () => void;
}) {
  return (
    <div
      role="status"
      className="flex flex-col items-center gap-2.5 border-t border-line px-6 pt-14 pb-[60px] text-center"
      data-testid="consent-empty"
    >
      <span className="grid size-11 place-items-center rounded-panel bg-bg-2 text-text-3">
        <ShieldIcon className="size-5" />
      </span>
      <span className="text-[14px] font-semibold">
        {filtered ? 'No entries of this kind yet' : 'No trust or consent decisions yet'}
      </span>
      <span className="max-w-[56ch] text-text-2">
        {filtered
          ? 'Decisions of this kind appear here the first time Verdict asks for one.'
          : 'When you trust a workspace, allow a cloud provider or a dependency audit, approve an MCP request or authorise probes, the decision is recorded here with its time and target.'}
      </span>
      {filtered ? (
        <Button variant="secondary" size="sm" className="mt-1.5" onClick={onShowAll}>
          Show all kinds
        </Button>
      ) : null}
    </div>
  );
}

function FilterChips({
  kind,
  counts,
  onPick,
}: {
  kind: KindFilter;
  counts: KindCounts | null;
  onPick: (kind: KindFilter) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Filter by kind"
      className="flex flex-wrap gap-1.5 px-[18px] pb-3.5"
    >
      {KIND_FILTERS.map((filter) => {
        const on = filter.kind === kind;
        return (
          <button
            key={filter.kind}
            type="button"
            aria-pressed={on}
            onClick={() => {
              onPick(filter.kind);
            }}
            className={`filter-chip inline-flex h-7 items-center gap-2 rounded-control border px-2.5 text-small font-medium whitespace-nowrap ${
              on ? 'border-line-2 bg-bg-3 text-text' : 'border-line text-text-2'
            }`}
            data-testid={`consent-filter-${filter.kind}`}
          >
            {filter.label}
            {counts === null || counts.all === 0 ? null : (
              <span
                className={`font-mono text-[11px] tabular-nums ${on ? 'text-accent' : 'text-text-3'}`}
              >
                {counts[filter.kind]}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function scrollToSection(id: string): void {
  document.getElementById(id)?.scrollIntoView({
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    block: 'start',
  });
}

/** The body for one list state, keyed by filter so a filter change swaps it. */
function ListBody({ state, now }: { state: ConsentHistoryListState; now: number }) {
  const { status, entries, error, kind } = state;
  if (status === 'loading' && entries.length === 0) {
    return <p className="border-t border-line px-[18px] py-4 text-small text-text-3">Loading…</p>;
  }
  if (status === 'error' && entries.length === 0) {
    return (
      <p role="alert" className="border-t border-line px-[18px] py-4 text-small text-failed">
        The history could not be read: {error}
      </p>
    );
  }
  if (entries.length === 0) {
    return (
      <TrustHistoryEmpty
        filtered={kind !== 'all'}
        onShowAll={() => {
          void state.setKind('all');
        }}
      />
    );
  }
  return (
    <>
      <TrustHistoryTable groups={groupByDay(entries, now)} />
      {state.nextCursor === null && status !== 'error' ? null : (
        <div className="flex items-center gap-3 border-t border-line px-[18px] py-3">
          {state.nextCursor === null ? null : (
            <Button
              variant="secondary"
              size="sm"
              busy={status === 'more'}
              onClick={() => {
                void state.loadMore();
              }}
              data-testid="consent-more"
            >
              Show older entries
            </Button>
          )}
          {status === 'error' ? (
            <span role="alert" className="text-small text-failed">
              {error}
            </span>
          ) : null}
        </div>
      )}
    </>
  );
}

/**
 * Settings › Trust and consent (SPEC §4.9): the append-only record of trust, consent and approval
 * decisions, newest first, grouped by day. Read-only: no edit or delete.
 */
export function TrustHistoryPanel() {
  const now = useNow(false);
  const titleId = useId();
  const [list] = useState(() => createConsentHistoryList(systemBackend()));
  const state = useStore(list);
  useEffect(() => {
    void list.getState().reload();
  }, [list]);
  return <TrustHistoryView state={state} now={now} titleId={titleId} />;
}

/** The panel for one list state (static, so tests render every state). */
export function TrustHistoryView({
  state,
  now,
  titleId,
}: {
  state: ConsentHistoryListState;
  now: number;
  titleId: string;
}) {
  return (
    <section
      aria-labelledby={titleId}
      className="min-w-0 overflow-hidden rounded-panel border border-line bg-bg-1"
      data-testid="trust-history"
    >
      <div className="flex flex-col gap-1.5 px-[18px] pt-4 pb-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 id={titleId} className="text-heading font-semibold">
            Trust and consent history
          </h2>
          <span className="inline-flex h-[22px] items-center gap-[5px] rounded-chip bg-bg-3 px-2 text-small font-medium whitespace-nowrap text-text-2">
            <LockIcon className="size-3" strokeWidth={2.2} />
            Read-only
          </span>
          <span
            className="ml-auto text-small text-text-3 tabular-nums"
            data-testid="consent-summary"
          >
            {historySummary(state)}
          </span>
        </div>
        <p className="max-w-[78ch] text-text-2">
          Every decision that let Verdict start a project, contact a server outside this computer or
          probe an app, newest first. Entries are only ever added: a revoke is a new entry, nothing
          is edited or removed.
        </p>
      </div>

      <FilterChips
        kind={state.kind}
        counts={state.counts}
        onPick={(kind) => {
          if (kind !== state.kind) {
            void state.setKind(kind);
          }
        }}
      />

      <ViewTransition viewKey={state.kind}>
        <ListBody state={state} now={now} />
      </ViewTransition>

      <div className="flex items-start gap-2.5 border-t border-line bg-bg-0 px-[18px] pt-3 pb-3.5 text-small leading-[18px] text-text-3">
        <InfoIcon className="mt-px size-3.5 shrink-0" />
        <span>
          Kept in this computer’s Verdict database. No keys, passwords, cookies or tokens are
          recorded. To change a decision, go where it lives:{' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              scrollToSection('settings-providers');
            }}
          >
            Providers
          </button>{' '}
          for cloud consent,{' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              scrollToSection('settings-projects');
            }}
          >
            Projects
          </button>{' '}
          for dependency audits. Workspace trust is asked again when a project’s scripts change;
          probe authorisations last one run and are asked again.
        </span>
      </div>
    </section>
  );
}
