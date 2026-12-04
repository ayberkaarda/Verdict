import { useId } from 'react';
import { useHistoryBackend } from '../app/history';
import type {
  HistoryDiff,
  HistoryDiffEntry,
  RunDetail,
  RunListItem,
  RunResultInfo,
} from '../engine/history-types';
import { runDuration, runLabel, scoreText } from '../ui/format';
import {
  DIFF_GROUPS,
  type DiffGroupKey,
  entryTarget,
  modelCallsOf,
  revisionLine,
  runDurationMs,
  unchangedCount,
} from '../ui/history-view';
import { STATUS_STYLE } from '../ui/status-style';
import { useResource } from '../ui/use-resource';
import { Panel } from './primitives';

function timeOf(at: number): string {
  return new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function dayWord(at: number, now: number): string {
  const day = (value: number) => new Date(value).toDateString();
  if (day(at) === day(now)) {
    return 'today';
  }
  if (day(at) === day(now - 86_400_000)) {
    return 'yesterday';
  }
  return new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** "today 14:32 vs 11:05", "yesterday 18:20 vs 2 Dec 16:11". */
function whenLine(before: RunListItem, after: RunListItem, now: number): string {
  const afterDay = dayWord(after.startedAt, now);
  const beforeDay = dayWord(before.startedAt, now);
  return afterDay === beforeDay
    ? `${afterDay} ${timeOf(after.startedAt)} vs ${timeOf(before.startedAt)}`
    : `${afterDay} ${timeOf(after.startedAt)} vs ${beforeDay} ${timeOf(before.startedAt)}`;
}

function resultOf(
  detail: RunDetail | null | undefined,
  id: string | undefined,
): RunResultInfo | undefined {
  return id === undefined ? undefined : detail?.results.find((result) => result.id === id);
}

/** One line of context for a diff entry, from the results the two runs stored. */
function entryNote(
  group: DiffGroupKey,
  before: RunResultInfo | undefined,
  after: RunResultInfo | undefined,
  beforeLabel: string,
): string {
  switch (group) {
    case 'newFailures':
      return after?.errorMessage ?? 'Failed in this run';
    case 'fixed':
      return before?.errorMessage === null || before?.errorMessage === undefined
        ? `Failed in ${beforeLabel}`
        : `Failed in ${beforeLabel}: ${before.errorMessage}`;
    case 'stillFailing':
      return after?.errorMessage ?? 'Failed in both runs';
    case 'newlyFlaky':
      return 'Failed once, passed on retry';
  }
}

function DiffRow({
  group,
  entry,
  diff,
  before,
  after,
  labels,
  onOpen,
}: {
  group: (typeof DIFF_GROUPS)[number];
  entry: HistoryDiffEntry;
  diff: HistoryDiff;
  before: RunDetail | null | undefined;
  after: RunDetail | null | undefined;
  labels: { before: string; after: string };
  onOpen: (runId: string, resultId: string) => void;
}) {
  const beforeResult = resultOf(before, entry.before?.resultId);
  const afterResult = resultOf(after, entry.after?.resultId);
  const shown = afterResult ?? beforeResult;
  const title = shown?.title ?? entry.slug;
  const priority = shown?.priority;
  const style = STATUS_STYLE[group.status];
  const { Icon } = style;
  const target = entryTarget(entry, diff);
  return (
    <li className="relative grid grid-cols-[22px_minmax(0,1fr)_auto] gap-x-3 border-t border-line py-3.5 first:border-t-0">
      <Icon aria-hidden className={`mt-0.5 size-4 ${style.text}`} strokeWidth={2.2} />
      <div className="min-w-0">
        {target === null ? (
          <span className="text-[14px] leading-5 font-medium text-text">{title}</span>
        ) : (
          <button
            type="button"
            onClick={() => {
              onOpen(target.runId, target.resultId);
            }}
            className="diff-link text-left text-[14px] leading-5 font-medium text-text"
            data-testid="diff-entry"
          >
            {title}
            <span className="sr-only"> · {group.label}, open the result</span>
          </button>
        )}
        <p
          className="mt-1 truncate text-small text-text-2"
          title={entryNote(group.key, beforeResult, afterResult, labels.before)}
        >
          {entryNote(group.key, beforeResult, afterResult, labels.before)}
        </p>
        <p className="mt-1 font-mono text-[11px] leading-4 text-text-3" data-testid="diff-revision">
          {revisionLine(entry, labels.before, labels.after)}
        </p>
      </div>
      <span className="pt-0.5 font-mono text-mono text-text-2">{priority ?? ''}</span>
    </li>
  );
}

/**
 * Two runs compared (SPEC §3.4): the score change, four counters and the specs grouped as new
 * failures, fixed, still failing and newly flaky. Each spec opens its TestDetail and shows the
 * revision each run executed.
 */
export function RunDiffPanel({
  before,
  after,
  now,
  onOpen,
  className,
}: {
  before: RunListItem;
  after: RunListItem;
  now: number;
  onOpen: (runId: string, resultId: string) => void;
  className?: string;
}) {
  const history = useHistoryBackend();
  const titleId = useId();
  const [diff] = useResource(`diff:${before.id}:${after.id}`, () =>
    history.diffRuns(before.id, after.id),
  );
  const [beforeDetail] = useResource(`run:${before.id}`, () => history.getRun(before.id));
  const [afterDetail] = useResource(`run:${after.id}`, () => history.getRun(after.id));
  const labels = { before: runLabel(before.id), after: runLabel(after.id) };

  const beforeScore = before.score?.overall ?? null;
  const afterScore = after.score?.overall ?? null;
  const delta =
    beforeScore === null || afterScore === null
      ? null
      : Math.round(afterScore * 100) - Math.round(beforeScore * 100);
  const beforeMs = runDurationMs(before);
  const afterMs = runDurationMs(after);
  const beforeCalls = modelCallsOf(beforeDetail.data?.metrics);
  const afterCalls = modelCallsOf(afterDetail.data?.metrics);
  const meta = [
    beforeMs === null || afterMs === null
      ? null
      : `${runDuration(beforeMs)} → ${runDuration(afterMs)}`,
    beforeCalls === null || afterCalls === null
      ? null
      : `${String(beforeCalls)} → ${String(afterCalls)} model calls`,
  ].filter((part): part is string => part !== null);
  const notes = after.score?.notes ?? [];

  const result = diff.status === 'ready' ? diff.data : undefined;
  const data = result?.ok === true ? result.diff : undefined;

  return (
    <Panel
      title={`${labels.after} compared with ${labels.before}`}
      titleId={titleId}
      className={className}
      right={<span className="text-small text-text-3">{whenLine(before, after, now)}</span>}
    >
      <div className="px-5 pt-5 pb-5" data-testid="run-diff">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
          <p
            className="flex items-baseline gap-2.5"
            aria-label={`Score ${scoreText(beforeScore)} to ${scoreText(afterScore)}`}
          >
            <span className="text-[20px] leading-7 text-text-2 tabular-nums">
              {scoreText(beforeScore)}
            </span>
            <span aria-hidden className="text-text-3">
              →
            </span>
            <span className="text-[34px] leading-10 font-semibold text-text tabular-nums">
              {scoreText(afterScore)}
            </span>
            {delta === null || delta === 0 ? null : (
              <span
                className={`text-[15px] font-semibold tabular-nums ${delta < 0 ? 'text-failed' : 'text-passed'}`}
              >
                {delta > 0 ? `+${String(delta)}` : `−${String(-delta)}`}
              </span>
            )}
          </p>
          <div className="text-right text-small leading-5 text-text-2">
            {notes.map((note) => (
              <p key={note}>{note}</p>
            ))}
            {meta.length === 0 ? null : (
              <p className="font-mono text-mono text-text-3">{meta.join(' · ')}</p>
            )}
          </div>
        </div>

        {result?.ok === false ? (
          <p role="alert" className="mt-5 text-failed">
            {result.message}
          </p>
        ) : diff.status === 'error' ? (
          <p role="alert" className="mt-5 text-failed">
            {diff.message}
          </p>
        ) : data === undefined ? (
          <p className="mt-5 text-text-3">Comparing…</p>
        ) : (
          <>
            <dl className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {DIFF_GROUPS.map((group) => {
                const count = data[group.key].length;
                return (
                  <div
                    key={group.key}
                    className="flex flex-col-reverse rounded-card bg-bg-2 px-3.5 py-3"
                  >
                    <dt className="text-small text-text-2">{group.label}</dt>
                    <dd
                      className={`text-[24px] leading-8 font-semibold tabular-nums ${count > 0 ? group.count : 'text-text-3'}`}
                    >
                      {String(count)}
                    </dd>
                  </div>
                );
              })}
            </dl>
            {DIFF_GROUPS.every((group) => data[group.key].length === 0) ? (
              <p className="mt-6 text-text-2">No test changed its outcome between these runs.</p>
            ) : (
              DIFF_GROUPS.map((group) =>
                data[group.key].length === 0 ? null : (
                  <section key={group.key} className="mt-6" aria-label={group.label}>
                    <h3 className="border-b border-line pb-2.5 text-[14px] leading-5 font-semibold text-text">
                      {group.label}
                    </h3>
                    <ul>
                      {data[group.key].map((entry) => (
                        <DiffRow
                          key={entry.specId}
                          group={group}
                          entry={entry}
                          diff={data}
                          before={beforeDetail.data}
                          after={afterDetail.data}
                          labels={labels}
                          onOpen={onOpen}
                        />
                      ))}
                    </ul>
                  </section>
                ),
              )
            )}
            <p className="mt-6 border-t border-line pt-4 text-small text-text-2">
              {String(unchangedCount(data, after.tests.total))} tests unchanged
            </p>
          </>
        )}
      </div>
    </Panel>
  );
}
