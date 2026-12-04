import { useId, useState } from 'react';
import { useNav } from '../app/nav';
import { Panel } from '../components/primitives';
import type { RunMode } from '../engine/run-events';
import {
  type RunState,
  countTests,
  elapsedMs,
  endReason,
  projectNameOf,
} from '../engine/run-state';
import { useRunStore } from '../engine/run-store';
import { runDuration, runLabel, scoreText, startedLabel } from '../ui/format';
import { MODES, modeInfo } from '../ui/modes';
import { BAND_FILL, scoreBand } from '../ui/status-style';
import { useNow } from '../ui/use-now';

type ModeFilter = 'all' | RunMode;

/** Minimal History: past runs with mode, score, counts and duration; a row opens RunView. */
export function HistoryScreen() {
  const history = useRunStore((state) => state.history);
  const openHistoryRun = useNav((state) => state.openHistoryRun);
  const [mode, setMode] = useState<ModeFilter>('all');
  const titleId = useId();
  const now = useNow(false);
  const runs = mode === 'all' ? history : history.filter((run) => run.mode === mode);

  return (
    <div className="px-6 pt-8 pb-10" data-testid="history">
      <div className="mx-auto max-w-[1180px]">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-title font-semibold tracking-[-0.01em]">History</h1>
            <p className="mt-1 text-text-2">
              {String(history.length)} {history.length === 1 ? 'run' : 'runs'} · newest first
            </p>
          </div>
          <select
            aria-label="Mode"
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as ModeFilter);
            }}
            className="h-8.5 cursor-pointer rounded-control border border-line-2 bg-bg-1 px-3 text-body font-semibold text-text"
          >
            <option value="all">All modes</option>
            {MODES.map((entry) => (
              <option key={entry.mode} value={entry.mode}>
                {entry.label}
              </option>
            ))}
          </select>
        </div>

        <Panel
          title="Runs"
          titleId={titleId}
          className="mt-6"
          right={
            <span className="text-small text-text-3">Comparing two runs arrives in Phase 3</span>
          }
        >
          {runs.length === 0 ? (
            <p className="px-5 py-8 text-text-3">
              {history.length === 0
                ? 'No finished runs yet. Runs appear here when they end.'
                : 'No runs in this mode.'}
            </p>
          ) : (
            <table className="w-full border-collapse text-left">
              <caption className="sr-only">Past runs</caption>
              <thead>
                <tr className="h-10 border-b border-line text-label tracking-[0.04em] text-text-3 uppercase">
                  <th scope="col" className="pl-5 font-semibold">
                    Run
                  </th>
                  <th scope="col" className="font-semibold">
                    Started
                  </th>
                  <th scope="col" className="font-semibold">
                    Project
                  </th>
                  <th scope="col" className="font-semibold">
                    Mode
                  </th>
                  <th scope="col" className="font-semibold">
                    Score
                  </th>
                  <th scope="col" className="pr-6 text-right font-semibold">
                    Tests
                  </th>
                  <th scope="col" className="pr-6 text-right font-semibold">
                    Failed
                  </th>
                  <th scope="col" className="pr-6 text-right font-semibold">
                    Flaky
                  </th>
                  <th scope="col" className="pr-5 text-right font-semibold">
                    Duration
                  </th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <HistoryRow
                    key={run.runId}
                    run={run}
                    now={now}
                    onOpen={() => {
                      openHistoryRun(run.runId);
                    }}
                  />
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </div>
  );
}

function endNote(run: RunState): { text: string; className: string } | undefined {
  const reason = endReason(run);
  if (run.status === 'cancelled') {
    return { text: 'Cancelled', className: 'text-text-3' };
  }
  if (run.status === 'failed') {
    return {
      text: `Failed${reason === undefined ? '' : ` · ${reason}`}`,
      className: 'text-failed',
    };
  }
  if (run.partial) {
    return {
      text: `Partial${reason === undefined ? '' : ` · ${reason}`}`,
      className: 'text-warn',
    };
  }
  return undefined;
}

function HistoryRow({ run, now, onOpen }: { run: RunState; now: number; onOpen: () => void }) {
  const counts = countTests(run.tests);
  const overall = run.score?.overall ?? null;
  const band = scoreBand(overall);
  const note = endNote(run);
  const duration = elapsedMs(run, 0);
  return (
    <tr className="row-action relative h-12 border-b border-line last:border-b-0">
      <td className="pl-5">
        <button
          type="button"
          onClick={onOpen}
          className="font-mono text-mono font-medium text-text after:absolute after:inset-0 after:content-['']"
          aria-label={`Open run ${runLabel(run.runId)}`}
        >
          {runLabel(run.runId)}
        </button>
      </td>
      <td className="py-2">
        <div className="text-text">{startedLabel(run.startedAt, now)}</div>
        {note === undefined ? null : (
          <div className={`text-small ${note.className}`}>{note.text}</div>
        )}
      </td>
      <td className="text-text-2">{projectNameOf(run.target)}</td>
      <td className="text-text-2">{modeInfo(run.mode).label}</td>
      <td>
        <div className="flex items-center gap-3">
          <span
            className={`w-7 tabular-nums ${overall === null ? 'text-text-3' : 'font-semibold text-text'}`}
          >
            {scoreText(overall)}
          </span>
          {overall === null ? null : (
            <span aria-hidden className="h-1 w-20 overflow-hidden rounded-full bg-bg-3">
              <span
                className={`block h-full rounded-full ${BAND_FILL[band]}`}
                style={{ width: `${String(Math.round(overall * 100))}%` }}
              />
            </span>
          )}
        </div>
      </td>
      <td className="pr-6 text-right text-text-2 tabular-nums">{String(counts.all)}</td>
      <td
        className={`pr-6 text-right tabular-nums ${counts.failed > 0 ? 'text-failed' : 'text-text-3'}`}
      >
        {String(counts.failed)}
      </td>
      <td
        className={`pr-6 text-right tabular-nums ${counts.flaky > 0 ? 'text-flaky' : 'text-text-3'}`}
      >
        {String(counts.flaky)}
      </td>
      <td className="pr-5 text-right font-mono text-mono text-text-2 tabular-nums">
        {runDuration(duration)}
      </td>
    </tr>
  );
}
