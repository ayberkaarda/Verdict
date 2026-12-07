import { type RunState, adaptiveKnown, adaptiveOf } from '../engine/run-state';
import { adaptStopWord } from '../ui/adaptive';
import { clock } from '../ui/format';
import { type ModelRoles, PHASE_SLOTS, modeInfo, skipReason } from '../ui/modes';
import { REASON_TEXT } from '../ui/probes';
import { CheckIcon, RefreshIcon, WarningIcon } from './icons';

type SegmentState = 'done' | 'active' | 'skipped' | 'pending';

/** One bar segment: a phase, or one adaptive round. */
export interface PhaseSegment {
  key: string;
  label: string;
  /** Flex weight: the sub-budget (SPEC §3.1). */
  weightMs: number;
  state: SegmentState;
  /** Time spent: the done duration, or the active time so far. */
  spentMs: number;
  /** The line under a skipped segment. */
  reason: string;
  /** Extra after the time of a done segment (`+6` specs added by an adaptive round). */
  doneNote?: string;
  /** Adaptive rounds use the loop glyph while active and a narrower minimum width. */
  adaptive?: boolean;
  /** The Probe segment (Deep): wider minimum so its state text fits. */
  probe?: boolean;
  /** A done segment whose phase did not finish its work (probes stopped at the deadline). */
  incomplete?: boolean;
  /** Its time was not recorded (a run read back from the engine has no phase events). */
  timeUnknown?: boolean;
}

/**
 * The phase bar's segments in run order: the fixed phases, with one Adapt segment per adaptive
 * round of the mode between Analyze and Scan (SPEC §3.1). Without a planner model the rounds
 * collapse into one skipped Adapt segment.
 */
export function phaseSegments(run: RunState, elapsed: number, models?: ModelRoles): PhaseSegment[] {
  const finished = run.status !== 'running';
  const mode = modeInfo(run.mode);
  const segments: PhaseSegment[] = [];
  for (const slot of PHASE_SLOTS) {
    if (slot.phase === 'probing' && mode.probeMs === 0) {
      // Quick and Standard have no PROBING phase event, so no Probe segment.
      continue;
    }
    const phase = run.phases[slot.phase];
    let state: SegmentState = phase?.status ?? 'pending';
    if (finished && state === 'pending') {
      state = 'skipped';
    }
    const started = phase?.startedMs ?? 0;
    const spentMs =
      state === 'done'
        ? (phase?.endedMs ?? started) - started
        : state === 'active'
          ? Math.max(0, elapsed - started)
          : 0;
    if (slot.phase === 'probing') {
      const probes = run.summary?.scanner?.probes;
      // A stored run has no phase events: the recorded probe summary gives the final state, and
      // the time stays unknown.
      const reconstructed =
        finished && phase === undefined && probes !== undefined && probes.status !== 'not_run';
      const final: SegmentState = reconstructed ? 'done' : state;
      const incomplete = final === 'done' && probes?.status === 'incomplete';
      segments.push({
        key: slot.phase,
        label: slot.label,
        weightMs: mode.probeMs,
        // A probe phase that never started is reported by its summary as not run.
        state: probes?.status === 'not_run' && state !== 'active' ? 'skipped' : final,
        spentMs,
        ...(reconstructed ? { timeUnknown: true } : {}),
        reason:
          probes?.reason === undefined
            ? state === 'skipped'
              ? 'skipped'
              : ''
            : REASON_TEXT[probes.reason],
        probe: true,
        ...(incomplete ? { incomplete } : {}),
      });
      continue;
    }
    segments.push({
      key: slot.phase,
      label: slot.label,
      // SCANNING has its own share of a Standard or Deep budget (SPEC §3.1).
      weightMs: slot.phase === 'scanning' && mode.scanMs > 0 ? mode.scanMs : slot.quickBudgetMs,
      state,
      spentMs,
      reason: skipReason(slot, run.mode, run.target.kind === 'attach', models),
    });
    if (slot.phase === 'analyzing' && mode.adaptiveRounds > 0) {
      segments.push(...adaptSegments(run, elapsed, models));
    }
  }
  return segments;
}

function adaptSegments(run: RunState, elapsed: number, models?: ModelRoles): PhaseSegment[] {
  const mode = modeInfo(run.mode);
  const adaptive = adaptiveOf(run);
  const finished = run.status !== 'running';
  const single = (state: SegmentState, reason: string): PhaseSegment[] => [
    {
      key: 'adapt',
      label: 'Adapt',
      weightMs: mode.adaptRoundMs,
      state,
      spentMs: 0,
      reason,
      adaptive: true,
    },
  ];
  if (!adaptiveKnown(run)) {
    // A stored run without round details: no claim either way.
    return single('pending', '');
  }
  const word = adaptStopWord(adaptive.stop);
  const noModel =
    models !== undefined && !models.planner && run.phases.planning?.status === 'skipped';
  if (adaptive.rounds.length === 0 && (adaptive.skipped || adaptive.stop !== null || noModel)) {
    return single('skipped', `skipped · ${word ?? (noModel ? 'no model' : 'not run')}`);
  }
  const count = Math.max(mode.adaptiveRounds, adaptive.rounds.length);
  const segments: PhaseSegment[] = [];
  for (let index = 0; index < count; index += 1) {
    const round = adaptive.rounds[index];
    const label = `Adapt ${String(index + 1)}`;
    if (round === undefined) {
      segments.push({
        key: `adapt-${String(index + 1)}`,
        label,
        weightMs: mode.adaptRoundMs,
        state: finished || adaptive.stop !== null ? 'skipped' : 'pending',
        spentMs: 0,
        reason: word ?? 'not run',
        adaptive: true,
      });
      continue;
    }
    const done = round.stage === 'done';
    const spentMs = done
      ? (round.endedMs ?? round.startedMs) - round.startedMs
      : Math.max(0, elapsed - round.startedMs);
    segments.push({
      key: `adapt-${String(round.round)}`,
      label,
      weightMs: mode.adaptRoundMs,
      state: done ? 'done' : 'active',
      spentMs,
      reason: '',
      ...(round.accepted === undefined ? {} : { doneNote: `+${String(round.accepted)}` }),
      adaptive: true,
    });
  }
  return segments;
}

/**
 * Phase progress: segments weighted by their sub-budget (SPEC §3.1). Done segments are full,
 * the active one fills with time spent against its sub-budget, skipped ones are dashed.
 */
export function PhaseBar({
  run,
  elapsed,
  models,
}: {
  run: RunState;
  elapsed: number;
  /** Which roles have a model, for the reason under a skipped model phase. */
  models?: ModelRoles;
}) {
  const segments = phaseSegments(run, elapsed, models);
  const many = segments.filter((segment) => segment.adaptive === true).length > 3;
  return (
    <ol aria-label="Run phases" className="flex w-full gap-1.5" data-testid="phase-bar">
      {segments.map((segment) => {
        const { state, spentMs: spent } = segment;
        const budget = segment.weightMs;
        const fill = state === 'done' ? 1 : state === 'active' ? Math.min(1, spent / budget) : 0;
        const incomplete = segment.incomplete === true;
        const time = segment.timeUnknown === true ? 'time not recorded' : clock(spent);
        const stateWord =
          state === 'done' && incomplete
            ? `incomplete after ${time}`
            : state === 'done'
              ? `done in ${time}${segment.doneNote === undefined ? '' : `, ${segment.doneNote} specs`}`
              : state === 'active'
                ? `running, ${clock(spent)} of ${clock(budget)}`
                : state === 'skipped'
                  ? `skipped, ${segment.reason}`
                  : 'pending';
        // Deep has five rounds: the bar compacts so all its segments fit at 1024 px. Space goes
        // by need: the active round is wide, done rounds show their time, pending ones a number.
        const adaptive = segment.adaptive === true;
        const [minWidth, grow] =
          segment.probe === true
            ? ['min-w-[100px]', many ? 12 : budget]
            : !many
              ? ['min-w-[92px]', budget]
              : !adaptive
                ? ['min-w-[64px]', 10]
                : state === 'active'
                  ? ['min-w-[92px]', 12]
                  : state === 'done'
                    ? ['min-w-[40px]', 5]
                    : ['min-w-[28px]', 3];
        const round = /^Adapt (\d+)$/.exec(segment.label)?.[1];
        const label = many && round !== undefined && state !== 'active' ? round : segment.label;
        const note = many ? undefined : segment.doneNote;
        return (
          <li
            key={segment.key}
            className={minWidth}
            style={{ flexGrow: grow, flexBasis: 0 }}
            aria-label={`${segment.label}: ${stateWord}`}
            aria-current={state === 'active' ? 'step' : undefined}
            data-segment={segment.key}
            data-state={state}
          >
            <div
              aria-hidden
              className={`relative h-1 overflow-hidden rounded-full ${state === 'skipped' ? 'bg-transparent' : 'bg-bg-3'}`}
            >
              {state === 'skipped' ? (
                <span className="absolute inset-x-0 top-1/2 h-0 -translate-y-1/2 border-t border-dashed border-line-2" />
              ) : (
                <span
                  className={`${state === 'active' ? 'phase-fill bg-accent' : incomplete ? 'bar-fill bg-warn/55' : 'bar-fill bg-accent/55'} absolute inset-0 rounded-full`}
                  style={{ transform: `scaleX(${String(fill)})` }}
                />
              )}
            </div>
            <div aria-hidden className="mt-2.5 min-w-0 pr-1">
              <div
                className={`flex items-center gap-1 truncate text-small ${
                  state === 'active'
                    ? 'font-semibold text-text'
                    : state === 'done'
                      ? 'text-text-2'
                      : 'text-text-3'
                }`}
              >
                {state === 'done' && incomplete ? (
                  <WarningIcon className="size-3 shrink-0 text-warn" strokeWidth={2.2} />
                ) : state === 'done' ? (
                  <CheckIcon className="size-3 shrink-0 text-text-2" />
                ) : null}
                {state === 'active' && segment.probe === true ? (
                  <span
                    aria-hidden
                    className="size-1.5 shrink-0 animate-pulse-soft rounded-full bg-accent"
                  />
                ) : null}
                {state === 'active' && segment.adaptive === true ? (
                  <RefreshIcon className="size-3 shrink-0 text-accent" strokeWidth={2.2} />
                ) : null}
                <span className="truncate">{label}</span>
              </div>
              <div
                className={`mt-0.5 truncate font-mono text-mono tabular-nums ${state === 'active' ? 'text-text' : incomplete ? 'text-warn' : 'text-text-3'}`}
              >
                {state === 'done' && incomplete
                  ? 'incomplete'
                  : state === 'done'
                    ? `${segment.timeUnknown === true ? '—' : clock(spent)}${note === undefined ? '' : ` · ${note}`}`
                    : state === 'active'
                      ? `${clock(spent)} / ${clock(budget)}`
                      : state === 'skipped'
                        ? segment.reason
                        : ' '}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
