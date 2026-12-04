import { useId, useMemo, useState } from 'react';
import type { RunResultInfo } from '../engine/history-types';
import { type TestCounts, type TestRow, countTests } from '../engine/run-state';
import { seconds } from '../ui/format';
import { type DisplayStatus, STATUS_STYLE } from '../ui/status-style';
import { Panel, StatusIcon } from './primitives';

type Filter = 'all' | 'passed' | 'failed' | 'flaky' | 'running' | 'skipped';

const FILTERS: { key: Filter; label: string; count: string }[] = [
  { key: 'all', label: 'All', count: 'text-text' },
  { key: 'passed', label: 'Passed', count: 'text-passed' },
  { key: 'failed', label: 'Failed', count: 'text-failed' },
  { key: 'flaky', label: 'Flaky', count: 'text-flaky' },
  { key: 'running', label: 'Running', count: 'text-accent' },
  { key: 'skipped', label: 'Skipped', count: 'text-text-2' },
];

/** Running first, then what needs attention, then the rest; newest first inside a group. */
const ORDER: Record<TestRow['state'], number> = {
  running: 0,
  failed: 1,
  timeout: 1,
  flaky: 2,
  passed: 3,
  skipped: 4,
};

function bucket(state: TestRow['state']): Exclude<Filter, 'all'> {
  return state === 'timeout' ? 'failed' : state;
}

const PRIORITY_CLASS = { p0: 'font-medium text-text', p1: 'text-text-2', p2: 'text-text-3' };

/** A row as shown: the live row plus what the stored result adds (attempts, heal, result id). */
export interface ShownTest {
  row: TestRow;
  status: DisplayStatus;
  note: { text: string; className: string } | null;
  resultId: string | undefined;
}

/**
 * What a test row says: "passed with heal (pending approval)" in the healed colour, a flaky
 * row's retry, or the failure message. The stored result wins over the live event where both
 * exist.
 */
export function shownTest(row: TestRow, stored: RunResultInfo | undefined): ShownTest {
  const attempts = stored?.attempts ?? row.attempts ?? 1;
  const heal =
    stored === undefined
      ? row.heal
      : stored.healPending
        ? 'pending'
        : stored.healed
          ? 'revision'
          : undefined;
  const resultId = stored?.id ?? row.resultId;
  if (row.state === 'passed' && heal === 'pending') {
    return {
      row,
      status: 'healed',
      note: { text: 'passed with heal (pending approval)', className: 'text-healed' },
      resultId,
    };
  }
  if (row.state === 'flaky') {
    return {
      row,
      status: 'flaky',
      note: {
        text: `failed once, passed on retry · ${String(Math.max(2, attempts))} attempts`,
        className: 'text-flaky',
      },
      resultId,
    };
  }
  return {
    row,
    status: row.state,
    note:
      row.message === undefined
        ? heal === 'revision' && row.state === 'passed'
          ? { text: 'passed with heal · new revision', className: 'text-text-3' }
          : null
        : { text: row.message, className: 'text-text-2' },
    resultId,
  };
}

export function TestTable({
  tests,
  live,
  className,
  stored,
  onOpen,
}: {
  tests: readonly TestRow[];
  live: boolean;
  className?: string;
  /** Stored results by test id, once the engine has them. */
  stored?: ReadonlyMap<string, RunResultInfo> | undefined;
  /** Opens a result's TestDetail. */
  onOpen?: ((resultId: string) => void) | undefined;
}) {
  const titleId = useId();
  const [filter, setFilter] = useState<Filter>('all');
  const counts: TestCounts = useMemo(() => countTests(tests), [tests]);
  const rows = useMemo(() => {
    const indexed = tests.map((row, index) => ({ row, index }));
    return indexed
      .filter(({ row }) => filter === 'all' || bucket(row.state) === filter)
      .sort((a, b) => ORDER[a.row.state] - ORDER[b.row.state] || b.index - a.index)
      .map(({ row }) => row);
  }, [tests, filter]);

  return (
    <Panel
      title="Tests"
      titleId={titleId}
      className={className}
      bodyClassName="flex flex-1 flex-col"
      right={
        <div role="group" aria-label="Filter tests" className="flex flex-wrap justify-end gap-0.5">
          {FILTERS.filter(
            ({ key }) =>
              key === filter ||
              (key === 'skipped'
                ? counts.skipped > 0
                : key !== 'running' || live || counts.running > 0),
          ).map(({ key, label, count }) => {
            const pressed = filter === key;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={pressed}
                onClick={() => {
                  setFilter(key);
                }}
                className={`filter-chip flex h-7 items-center gap-1.5 rounded-control border px-2 text-small ${
                  pressed ? 'border-line-2 bg-bg-3 text-text' : 'border-transparent text-text-2'
                }`}
              >
                {label}
                <span className={`font-semibold tabular-nums ${count}`}>{String(counts[key])}</span>
              </button>
            );
          })}
        </div>
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <table className="w-full table-fixed border-collapse text-body">
          <caption className="sr-only">Tests of this run</caption>
          <colgroup>
            <col className="w-10" />
            <col />
            <col className="w-14" />
            <col className="w-24" />
          </colgroup>
          <thead className="sticky top-0 z-10 bg-bg-1">
            <tr className="h-8 border-b border-line text-left text-label font-semibold tracking-[0.04em] text-text-3 uppercase">
              <th scope="col">
                <span className="sr-only">Status</span>
              </th>
              <th scope="col" className="font-semibold">
                Test
              </th>
              <th scope="col" className="font-semibold">
                Pri
              </th>
              <th scope="col" className="pr-4 text-right font-semibold">
                Time
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const shown = shownTest(row, stored?.get(row.id));
              const style = STATUS_STYLE[shown.status];
              const { resultId } = shown;
              return (
                <tr
                  key={row.id}
                  data-testid="test-row"
                  data-status={shown.status}
                  className={`status-colour relative h-8 border-b border-line last:border-b-0 ${style.row} ${
                    resultId !== undefined && onOpen !== undefined ? 'row-action' : ''
                  }`}
                >
                  <td className="pl-4">
                    <StatusIcon status={shown.status} />
                  </td>
                  <td className="min-w-0 py-1.5 pr-3">
                    {resultId !== undefined && onOpen !== undefined ? (
                      <button
                        type="button"
                        onClick={() => {
                          onOpen(resultId);
                        }}
                        className="block w-full truncate text-left text-text after:absolute after:inset-0 after:content-['']"
                        title={row.title}
                      >
                        {row.title}
                      </button>
                    ) : (
                      <div className="truncate text-text" title={row.title}>
                        {row.title}
                      </div>
                    )}
                    {shown.note === null ? null : (
                      <div
                        className={`truncate text-small ${shown.note.className}`}
                        title={shown.note.text}
                      >
                        {shown.note.text}
                      </div>
                    )}
                  </td>
                  <td
                    className={`font-mono text-mono ${row.priority === undefined ? 'text-text-3' : PRIORITY_CLASS[row.priority]}`}
                  >
                    {row.priority ?? '–'}
                  </td>
                  <td className="pr-4 text-right font-mono text-mono text-text-2 tabular-nums">
                    {row.durationMs === undefined ? '' : seconds(row.durationMs)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 ? (
          <p className="px-4 py-6 text-small text-text-3">
            {tests.length === 0
              ? 'Smoke tests start as soon as the first page is discovered.'
              : 'No tests with this status.'}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
