import { useId, useMemo, useState } from 'react';
import type { LogLevel } from '../engine/run-events';
import type { LogRow } from '../engine/run-state';
import { logTime } from '../ui/format';
import { Panel } from './primitives';

type LevelFilter = 'all' | 'warn' | 'error';

const FILTERS: Record<LevelFilter, { label: string; keep: (level: LogLevel) => boolean }> = {
  all: { label: 'All levels', keep: () => true },
  warn: { label: 'Warnings and errors', keep: (level) => level !== 'info' },
  error: { label: 'Errors', keep: (level) => level === 'error' },
};

const TAG: Record<LogLevel, { text: string; className: string } | undefined> = {
  info: undefined,
  warn: { text: 'WARN', className: 'text-flaky' },
  error: { text: 'ERR', className: 'text-failed' },
};

/**
 * The run's event stream, newest pinned at the bottom: rows render newest-first inside a
 * `flex-col-reverse` scroller, so the view stays at the end without scroll code, and a reader
 * who scrolled up keeps their place. Rows do not animate in; they arrive too often to move.
 */
export function LiveLog({
  rows,
  live,
  className,
}: {
  rows: readonly LogRow[];
  live: boolean;
  className?: string;
}) {
  const titleId = useId();
  const [filter, setFilter] = useState<LevelFilter>('all');
  const visible = useMemo(() => {
    const keep = FILTERS[filter].keep;
    return rows.filter((row) => keep(row.level)).reverse();
  }, [rows, filter]);

  return (
    <Panel
      title="Live log"
      titleId={titleId}
      className={className}
      bodyClassName="flex flex-1 flex-col"
      right={
        <select
          aria-label="Log level"
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value as LevelFilter);
          }}
          className="h-7 cursor-pointer rounded-control bg-transparent px-1.5 text-small text-text-2 transition-colors hover:text-text"
        >
          {(Object.keys(FILTERS) as LevelFilter[]).map((key) => (
            <option key={key} value={key} className="bg-bg-1 text-text">
              {FILTERS[key].label}
            </option>
          ))}
        </select>
      }
    >
      <div
        role="log"
        aria-live="off"
        aria-labelledby={titleId}
        tabIndex={0}
        className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto px-4 py-3"
      >
        <ol className="flex flex-col-reverse">
          {visible.map((row) => {
            const tag = TAG[row.level];
            return (
              <li
                key={row.id}
                className="grid grid-cols-[64px_1fr] gap-x-3 py-[3px] font-mono text-mono"
              >
                <span className="text-text-3 tabular-nums">{logTime(row.atMs)}</span>
                <span className="min-w-0 break-words text-text">
                  {tag === undefined ? null : (
                    <span className={`mr-2 font-medium ${tag.className}`}>{tag.text}</span>
                  )}
                  {row.message}
                </span>
              </li>
            );
          })}
        </ol>
        {visible.length === 0 ? (
          <p className="py-2 text-small text-text-3">
            {rows.length === 0 ? 'Waiting for the first event.' : 'No rows at this level.'}
          </p>
        ) : null}
      </div>
      <div className="flex h-9 shrink-0 items-center gap-2 border-t border-line px-4 font-mono text-mono">
        {live ? (
          <>
            <span aria-hidden className="size-1.5 animate-pulse-soft rounded-full bg-accent" />
            <span className="text-accent">streaming</span>
          </>
        ) : (
          <span className="text-text-3">
            {String(rows.length)} {rows.length === 1 ? 'event' : 'events'}
          </span>
        )}
      </div>
    </Panel>
  );
}
