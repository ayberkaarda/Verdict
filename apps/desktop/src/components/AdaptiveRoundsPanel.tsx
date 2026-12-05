import { useId } from 'react';
import { type AdaptiveRound, type RunState, adaptiveKnown, adaptiveOf } from '../engine/run-state';
import { adaptStopWord, stopSentence } from '../ui/adaptive';
import { clock } from '../ui/format';
import { modeInfo } from '../ui/modes';
import { CheckIcon, CrossIcon } from './icons';
import { Panel } from './primitives';

/** The most progress pips an active round shows (one per streamed spec). */
const MAX_PIPS = 8;

/** Passed and failed counts of a round's tests. */
export function roundOutcomes(
  round: AdaptiveRound,
  tests: RunState['tests'],
): { passed: number; failed: number; running: number } {
  const ids = new Set(round.testIds);
  let passed = 0;
  let failed = 0;
  let running = 0;
  for (const test of tests) {
    if (!ids.has(test.id)) continue;
    if (test.state === 'running') running += 1;
    else if (test.state === 'passed' || test.state === 'flaky') passed += 1;
    else if (test.state === 'failed' || test.state === 'timeout') failed += 1;
  }
  return { passed, failed, running };
}

function CountTag({ children, accent = false }: { children: string; accent?: boolean }) {
  return (
    <span
      className={`inline-flex h-6 items-center rounded-chip px-2 text-small whitespace-nowrap tabular-nums ${
        accent ? 'bg-accent/14 font-semibold text-text' : 'bg-bg-3 text-text-2'
      }`}
    >
      {children}
    </span>
  );
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

function RoundRow({
  round,
  run,
  elapsed,
  budgetMs,
}: {
  round: AdaptiveRound;
  run: RunState;
  elapsed: number;
  budgetMs: number;
}) {
  const active = round.stage !== 'done' && run.status === 'running';
  const outcome = roundOutcomes(round, run.tests);
  const spent = active
    ? Math.max(0, elapsed - round.startedMs)
    : (round.endedMs ?? round.startedMs) - round.startedMs;
  const asked =
    round.requested === undefined
      ? 'Asking the planner for new specs aimed at the failures, findings and pages no test covered.'
      : `Asked for up to ${plural(round.requested, 'new spec')} across ${plural(round.focusAreas ?? 0, 'focus area')}.`;
  const started = round.testIds.length;
  const pipTotal = Math.min(MAX_PIPS, Math.max(round.accepted ?? MAX_PIPS, started, 1));
  const lit = Math.min(pipTotal, started);
  const progress =
    round.stage === 'adapting'
      ? 'waiting for the first spec'
      : `${plural(started, 'spec')} started, ${String(outcome.running)} still running`;
  const stateWord = active ? (round.stage === 'adapting' ? 'adapting' : 'running') : 'done';

  return (
    <li
      className={`grid grid-cols-[104px_minmax(0,1fr)_auto] gap-x-5 border-b border-line px-5 py-4 last:border-b-0 ${active ? 'bg-accent/4' : ''}`}
      data-testid={`adaptive-round-${String(round.round)}`}
      data-stage={round.stage}
    >
      <div>
        <p className="text-[14px] leading-5 font-semibold text-text">Round {String(round.round)}</p>
        <p
          className={`mt-1 flex items-center gap-1.5 text-small ${active ? 'text-accent' : 'text-text-2'}`}
        >
          {active ? (
            <span aria-hidden className="size-1.5 animate-pulse-soft rounded-full bg-accent" />
          ) : (
            <CheckIcon aria-hidden className="size-3.5" strokeWidth={2.2} />
          )}
          {stateWord}
        </p>
      </div>
      <div className="min-w-0">
        <p className="text-[14px] leading-5 text-text">{asked}</p>
        {round.accepted === undefined ? null : (
          <div className="mt-2 flex flex-wrap gap-1.5">
            <CountTag>{`${String(round.requested ?? 0)} requested`}</CountTag>
            <CountTag accent>{`${String(round.accepted)} added`}</CountTag>
            {(round.duplicates ?? 0) > 0 ? (
              <CountTag>{plural(round.duplicates ?? 0, 'duplicate')}</CountTag>
            ) : null}
            {(round.irrelevant ?? 0) > 0 ? (
              <CountTag>{`${String(round.irrelevant ?? 0)} not relevant`}</CountTag>
            ) : null}
          </div>
        )}
        {(round.duplicates ?? 0) > 0 ? (
          <p className="mt-2 text-small text-text-2">
            <span className="text-text-3">Duplicate · </span>same steps, slug or title as a spec of
            this run or project
          </p>
        ) : null}
        {(round.irrelevant ?? 0) > 0 ? (
          <p className="mt-1 text-small text-text-2">
            <span className="text-text-3">Not relevant · </span>a page outside the discovered routes
            or this run&apos;s origins
          </p>
        ) : null}
        {active ? (
          <div className="mt-2.5 flex items-center gap-3">
            <span aria-hidden className="flex gap-1">
              {Array.from({ length: pipTotal }, (_, index) => (
                <span
                  key={index}
                  className={`status-dot h-1 w-3.5 rounded-full ${index < lit ? 'bg-accent' : 'bg-line-2'}`}
                />
              ))}
            </span>
            <span className="text-small text-text-2">{progress}</span>
          </div>
        ) : null}
      </div>
      <div className="flex flex-col items-end gap-2">
        <span className="font-mono text-mono text-text-2 tabular-nums">
          {active ? `${clock(spent)} / ${clock(budgetMs)}` : clock(spent)}
        </span>
        {outcome.passed + outcome.failed === 0 ? null : (
          <span className="flex gap-1.5">
            <span
              className="inline-flex h-6 items-center gap-1 rounded-chip bg-passed/14 px-1.5 text-small font-semibold text-passed tabular-nums"
              aria-label={`${String(outcome.passed)} passed`}
            >
              <CheckIcon aria-hidden className="size-3.5" strokeWidth={2.4} />
              {String(outcome.passed)}
            </span>
            {outcome.failed === 0 ? null : (
              <span
                className="inline-flex h-6 items-center gap-1 rounded-chip bg-failed/14 px-1.5 text-small font-semibold text-failed tabular-nums"
                aria-label={`${String(outcome.failed)} failed`}
              >
                <CrossIcon aria-hidden className="size-3.5" strokeWidth={2.4} />
                {String(outcome.failed)}
              </span>
            )}
          </span>
        )}
      </div>
    </li>
  );
}

/**
 * The ADAPTING rounds of a Standard or Deep run (SPEC §3.1, §4.7): what each round asked for,
 * what was added or dropped and why, and how its specs did. The active round is tinted and shows
 * a pulse dot and progress pips.
 */
export function AdaptiveRoundsPanel({
  run,
  elapsed,
  className,
}: {
  run: RunState;
  elapsed: number;
  className?: string;
}) {
  const titleId = useId();
  const mode = modeInfo(run.mode);
  const adaptive = adaptiveOf(run);
  const { rounds } = adaptive;
  const current = rounds.at(-1);
  const live = run.status === 'running';
  const known = adaptiveKnown(run);
  const word = adaptStopWord(adaptive.stop);
  const stored = run.summary?.adaptive;
  const right = !known
    ? stored === undefined
      ? ''
      : `${String(stored.rounds)} ${stored.rounds === 1 ? 'round' : 'rounds'} · ${String(stored.accepted)} added`
    : rounds.length === 0 && (adaptive.skipped || word !== null)
      ? `skipped · ${word ?? 'not run'}`
      : current === undefined
        ? `${String(mode.adaptiveRounds)} at most`
        : `round ${String(current.round)} of ${String(Math.max(mode.adaptiveRounds, current.round))}`;
  const empty = !known
    ? 'Round details are not stored for this run; they show while a run is followed live.'
    : adaptive.stop !== null
      ? word === 'no model'
        ? 'No planner model can be used, so no round runs. The run goes on to Scan with the tests it has.'
        : `${stopSentence(adaptive.stop)} No round ran; the run goes on to Scan with the tests it has.`
      : adaptive.skipped
        ? 'ADAPTING was skipped. The run goes on to Scan with the tests it has.'
        : live
          ? 'The first round starts after the first analysis, while time, model calls and the test cap allow.'
          : 'No adaptive round ran in this run.';

  return (
    <Panel
      title={
        <>
          Adaptive rounds
          <span className="text-small font-normal text-text-3">up to 8 new specs a round</span>
        </>
      }
      titleId={titleId}
      className={className}
      bodyClassName="flex min-h-0 flex-1 flex-col"
      right={<span className="text-small text-text-3 tabular-nums">{right}</span>}
    >
      {rounds.length === 0 ? (
        <p className="flex-1 px-5 py-5 text-text-2" data-testid="adaptive-empty">
          {empty}
        </p>
      ) : (
        <ol aria-labelledby={titleId} className="min-h-0 flex-1 overflow-y-auto">
          {rounds.map((round) => (
            <RoundRow
              key={round.round}
              round={round}
              run={run}
              elapsed={elapsed}
              budgetMs={mode.adaptRoundMs}
            />
          ))}
        </ol>
      )}
      <p className="border-t border-line px-5 py-3.5 text-small leading-5 text-text-3">
        {adaptive.stop !== null && rounds.length > 0 ? (
          <span className="text-text-2">{stopSentence(adaptive.stop)} </span>
        ) : null}
        A round starts only while time, model calls and the {String(mode.maxTests)}-test cap allow.
        Specs that repeat an existing one, or target a page outside this run, are dropped before
        they run.
      </p>
    </Panel>
  );
}
