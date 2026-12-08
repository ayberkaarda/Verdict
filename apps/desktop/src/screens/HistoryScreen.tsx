import { useId, useMemo, useState } from 'react';
import { errorMessage } from '../app/backend';
import { useHistoryBackend } from '../app/history';
import { useNav } from '../app/nav';
import { Button } from '../components/Button';
import { CheckIcon, ExternalLinkIcon, ShareIcon } from '../components/icons';
import { Panel } from '../components/primitives';
import { RunDiffPanel } from '../components/RunDiffPanel';
import type { RunListItem, RunMode } from '../engine/history-types';
import { useRunStore } from '../engine/run-store';
import { ViewTransition } from '../motion/ViewTransition';
import { runDuration, runLabel, scoreText, startedLabel } from '../ui/format';
import {
  comparePair,
  listItemFromRunState,
  mergeRuns,
  runDurationMs,
  runEndNote,
  toggleSelection,
} from '../ui/history-view';
import { MODES, modeInfo } from '../ui/modes';
import { shareStore } from '../ui/share';
import { BAND_FILL, scoreBand } from '../ui/status-style';
import { useResource } from '../ui/use-resource';
import { useNow } from '../ui/use-now';

type ModeFilter = 'all' | RunMode;

/** Saves a JSON document through the webview's download (the renderer has no file access). */
function download(fileName: string, value: unknown): void {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

/** History: stored runs, two of them compared (SPEC §10), each run and spec one click away. */
export function HistoryScreen() {
  const history = useHistoryBackend();
  const localRuns = useRunStore((state) => state.history);
  const openHistoryRun = useNav((state) => state.openHistoryRun);
  const openTest = useNav((state) => state.openTest);
  const [mode, setMode] = useState<ModeFilter>('all');
  const [picked, setPicked] = useState<string[] | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState<{ text: string; error: boolean } | null>(null);
  const titleId = useId();
  const now = useNow(false);

  const [stored] = useResource(`runs:${String(localRuns.length)}`, () =>
    history.listRuns({ limit: 50 }),
  );
  const all = useMemo(
    () => mergeRuns(stored.data?.runs ?? [], localRuns.map(listItemFromRunState)),
    [stored.data, localRuns],
  );
  const runs = mode === 'all' ? all : all.filter((run) => run.mode === mode);
  const selected = picked ?? all.slice(0, 2).map((run) => run.id);
  const pair = comparePair(selected, all);
  const projectName = all.find((run) => run.projectName !== null)?.projectName ?? null;

  const exportRun = async () => {
    const run = pair?.[1] ?? all[0];
    if (run === undefined) {
      return;
    }
    setExporting(true);
    setExportNote(null);
    try {
      const document = await history.exportRun(run.id);
      if (document === null) {
        setExportNote({ text: `Run ${runLabel(run.id)} is not stored.`, error: true });
      } else {
        const name = `verdict-run-${run.id}.json`;
        download(name, document);
        setExportNote({ text: `Saved ${name}`, error: false });
      }
    } catch (error) {
      setExportNote({ text: errorMessage(error), error: true });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="px-8 pt-8 pb-10" data-testid="history">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[26px] leading-8 font-semibold tracking-[-0.01em]">History</h1>
          <p className="mt-1.5 text-text-2">
            {[
              projectName,
              `${String(all.length)} ${all.length === 1 ? 'run' : 'runs'}`,
              'kept specs run first',
            ]
              .filter((part): part is string => part !== null)
              .join(' · ')}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {exportNote === null ? null : (
            <span
              role={exportNote.error ? 'alert' : 'status'}
              className={`text-small ${exportNote.error ? 'text-failed' : 'text-text-3'}`}
            >
              {exportNote.text}
            </span>
          )}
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
          <Button
            variant="ghost"
            icon={<ExternalLinkIcon />}
            busy={exporting}
            disabled={all.length === 0}
            onClick={() => {
              void exportRun();
            }}
            title={pair === null ? undefined : `Export run ${runLabel(pair[1].id)} as JSON`}
            data-testid="export-report"
          >
            Export report
          </Button>
        </div>
      </div>

      <div className="mt-6 grid items-start gap-5 xl:grid-cols-[minmax(0,1.5fr)_minmax(400px,1fr)]">
        <Panel
          title="Runs"
          titleId={titleId}
          right={
            <span className="text-small text-text-3">
              {selected.length === 0
                ? 'Pick two runs to compare'
                : `${String(selected.length)} selected · compare any two runs`}
            </span>
          }
        >
          {runs.length === 0 ? (
            <p className="px-5 py-8 text-text-3">
              {stored.status === 'loading' && all.length === 0
                ? 'Loading runs…'
                : all.length === 0
                  ? 'No finished runs yet. Runs appear here when they end.'
                  : 'No runs in this mode.'}
            </p>
          ) : (
            <table className="w-full border-collapse text-left">
              <caption className="sr-only">Past runs; check two to compare them</caption>
              <thead>
                <tr className="h-10 border-b border-line text-label tracking-[0.04em] text-text-3 uppercase">
                  <th scope="col" className="w-12 pl-5">
                    <span className="sr-only">Compare</span>
                  </th>
                  <th scope="col" className="w-20 font-semibold">
                    Run
                  </th>
                  <th scope="col" className="pr-3 font-semibold">
                    Started
                  </th>
                  <th scope="col" className="pr-4 font-semibold">
                    Mode
                  </th>
                  <th scope="col" className="font-semibold">
                    Score
                  </th>
                  <th scope="col" className="pr-5 text-right font-semibold">
                    Security
                  </th>
                  <th scope="col" className="pr-5 text-right font-semibold">
                    Tests
                  </th>
                  <th scope="col" className="pr-5 text-right font-semibold">
                    Failed
                  </th>
                  <th scope="col" className="pr-5 text-right font-semibold">
                    Flaky
                  </th>
                  <th scope="col" className="pr-5 text-right font-semibold">
                    Duration
                  </th>
                  <th scope="col" className="w-10 pr-2">
                    <span className="sr-only">Share</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <HistoryRow
                    key={run.id}
                    run={run}
                    now={now}
                    checked={selected.includes(run.id)}
                    onToggle={() => {
                      setPicked(toggleSelection(selected, run.id));
                    }}
                    onOpen={() => {
                      openHistoryRun(run.id);
                    }}
                  />
                ))}
              </tbody>
            </table>
          )}
          {stored.status === 'error' ? (
            <p className="border-t border-line px-5 py-3 text-small text-text-3">
              Stored runs could not be loaded ({stored.message}); showing the runs this window
              followed.
            </p>
          ) : null}
        </Panel>

        {pair === null ? (
          <Panel title="Compare runs">
            <p className="px-5 py-8 text-text-3">
              Check two runs to see what changed: new failures, fixed tests, tests still failing and
              newly flaky ones.
            </p>
          </Panel>
        ) : (
          <ViewTransition viewKey={`${pair[0].id}:${pair[1].id}`}>
            <RunDiffPanel
              before={pair[0]}
              after={pair[1]}
              now={now}
              onOpen={(runId, resultId) => {
                openTest({ runId, resultId, from: 'history' });
              }}
            />
          </ViewTransition>
        )}
      </div>
    </div>
  );
}

/** Why a run has no security sub-score, for the cell's tooltip. */
function securityNa(run: RunListItem): string {
  if (run.mode === 'quick') {
    return 'Quick mode has no scanner';
  }
  return run.status === 'running' ? 'Scanning' : 'The scanner did not complete';
}

const NOTE_TONE = { warn: 'text-warn', failed: 'text-failed', muted: 'text-text-3' } as const;

function HistoryRow({
  run,
  now,
  checked,
  onToggle,
  onOpen,
}: {
  run: RunListItem;
  now: number;
  checked: boolean;
  onToggle: () => void;
  onOpen: () => void;
}) {
  const overall = run.score?.overall ?? null;
  const security = run.score?.security ?? null;
  const band = scoreBand(overall);
  const note = runEndNote(run);
  const duration = runDurationMs(run);
  const failed = run.tests.failed + run.tests.timeout;
  return (
    <tr
      className={`row-action relative h-12 border-b border-line last:border-b-0 ${checked ? 'bg-bg-2' : ''}`}
      data-testid="history-row"
    >
      <td className="relative z-10 pl-5">
        <label className="history-check grid size-5 place-items-center">
          <input
            type="checkbox"
            checked={checked}
            onChange={onToggle}
            aria-label={`Compare run ${runLabel(run.id)}`}
            className="peer sr-only"
          />
          <span
            aria-hidden
            className={`grid size-[18px] place-items-center rounded-chip border peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent ${
              checked ? 'border-accent bg-accent text-on-accent' : 'border-line-2 bg-bg-1'
            }`}
          >
            {checked ? <CheckIcon className="size-3.5" strokeWidth={3} /> : null}
          </span>
        </label>
      </td>
      <td>
        <button
          type="button"
          onClick={onOpen}
          className="font-mono text-mono font-medium text-text after:absolute after:inset-0 after:content-['']"
          aria-label={`Open run ${runLabel(run.id)}`}
        >
          {runLabel(run.id)}
        </button>
      </td>
      <td className="py-2 pr-3">
        <div className="whitespace-nowrap text-text">{startedLabel(run.startedAt, now)}</div>
        {note === null ? null : (
          <div className={`text-small ${NOTE_TONE[note.tone]}`}>{note.text}</div>
        )}
      </td>
      <td className="pr-4 text-text-2">{modeInfo(run.mode).label}</td>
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
      <td
        className={`pr-5 text-right tabular-nums ${security === null ? 'text-text-3' : 'text-text-2'}`}
        title={security === null ? securityNa(run) : undefined}
      >
        {scoreText(security)}
      </td>
      <td className="pr-5 text-right text-text-2 tabular-nums">{String(run.tests.total)}</td>
      <td className={`pr-5 text-right tabular-nums ${failed > 0 ? 'text-failed' : 'text-text-3'}`}>
        {String(failed)}
      </td>
      <td
        className={`pr-5 text-right tabular-nums ${run.tests.flaky > 0 ? 'text-flaky' : 'text-text-3'}`}
      >
        {String(run.tests.flaky)}
      </td>
      <td className="pr-5 text-right font-mono text-mono text-text-2 tabular-nums">
        {duration === null ? '–' : runDuration(duration)}
      </td>
      <td className="relative z-10 pr-2 text-right">
        {run.status === 'running' ? null : (
          <Button
            variant="ghost"
            size="sm"
            className="size-8 justify-center px-0"
            icon={<ShareIcon />}
            aria-label={`Share report of run ${runLabel(run.id)}`}
            aria-haspopup="dialog"
            title="Share report"
            onClick={() => {
              shareStore()
                .getState()
                .openFor({
                  runId: run.id,
                  runLabel: runLabel(run.id),
                  projectName: run.projectName,
                });
            }}
            data-testid="history-share"
          />
        )}
      </td>
    </tr>
  );
}
