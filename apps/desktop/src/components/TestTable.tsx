import { useId, useMemo, useState } from 'react';
import { type TestCounts, type TestRow, countTests } from '../engine/run-state';
import { seconds } from '../ui/format';
import { STATUS_STYLE } from '../ui/status-style';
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

export function TestTable({
  tests,
  live,
  className,
}: {
  tests: readonly TestRow[];
  live: boolean;
  className?: string;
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
              const style = STATUS_STYLE[row.state];
              return (
                <tr
                  key={row.id}
                  className={`status-colour h-8 border-b border-line last:border-b-0 ${style.row}`}
                >
                  <td className="pl-4">
                    <StatusIcon status={row.state} />
                  </td>
                  <td className="min-w-0 py-1.5 pr-3">
                    <div className="truncate text-text" title={row.title}>
                      {row.title}
                    </div>
                    {row.message === undefined ? null : (
                      <div className="truncate text-small text-text-2" title={row.message}>
                        {row.message}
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
