import type { RunState } from '../engine/run-state';
import { clock } from '../ui/format';
import { type ModelRoles, PHASE_SLOTS, skipReason } from '../ui/modes';
import { CheckIcon } from './icons';

type SegmentState = 'done' | 'active' | 'skipped' | 'pending';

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
  const finished = run.status !== 'running';
  return (
    <ol aria-label="Run phases" className="flex w-full gap-1.5">
      {PHASE_SLOTS.map((slot) => {
        const phase = run.phases[slot.phase];
        let state: SegmentState = phase?.status ?? 'pending';
        if (finished && state === 'pending') {
          state = 'skipped';
        }
        const started = phase?.startedMs ?? 0;
        const spent =
          state === 'done'
            ? (phase?.endedMs ?? started) - started
            : state === 'active'
              ? Math.max(0, elapsed - started)
              : 0;
        const fill =
          state === 'done' ? 1 : state === 'active' ? Math.min(1, spent / slot.quickBudgetMs) : 0;
        const reason = skipReason(slot, run.mode, run.target.kind === 'attach', models);
        const stateWord =
          state === 'done'
            ? `done in ${clock(spent)}`
            : state === 'active'
              ? `running, ${clock(spent)} of ${clock(slot.quickBudgetMs)}`
              : state === 'skipped'
                ? `skipped, ${reason}`
                : 'pending';
        return (
          <li
            key={slot.phase}
            className="min-w-[92px]"
            style={{ flexGrow: slot.quickBudgetMs, flexBasis: 0 }}
            aria-label={`${slot.label}: ${stateWord}`}
            aria-current={state === 'active' ? 'step' : undefined}
          >
            <div
              aria-hidden
              className={`relative h-1 overflow-hidden rounded-full ${state === 'skipped' ? 'bg-transparent' : 'bg-bg-3'}`}
            >
              {state === 'skipped' ? (
                <span className="absolute inset-x-0 top-1/2 h-0 -translate-y-1/2 border-t border-dashed border-line-2" />
              ) : (
                <span
                  className={`${state === 'active' ? 'phase-fill bg-accent' : 'bar-fill bg-accent/55'} absolute inset-0 rounded-full`}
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
                {state === 'done' ? <CheckIcon className="size-3 shrink-0 text-text-2" /> : null}
                <span className="truncate">{slot.label}</span>
              </div>
              <div
                className={`mt-0.5 truncate font-mono text-mono tabular-nums ${state === 'active' ? 'text-text' : 'text-text-3'}`}
              >
                {state === 'done'
                  ? clock(spent)
                  : state === 'active'
                    ? `${clock(spent)} / ${clock(slot.quickBudgetMs)}`
                    : state === 'skipped'
                      ? reason
                      : ' '}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
