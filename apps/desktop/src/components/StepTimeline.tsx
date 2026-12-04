import { useEffect, useRef } from 'react';
import { Presence } from '../motion/Presence';
import { prefersReducedMotion } from '../motion/reduced-motion';
import type { TimelineStatus, TimelineStep } from '../ui/bundle-view';
import { seconds } from '../ui/format';
import { CheckIcon, CrossIcon, DashIcon, PlusRingIcon } from './icons';

const STEP_STYLE: Record<
  TimelineStatus,
  { label: string; ring: string; text: string; Icon: typeof CheckIcon }
> = {
  passed: {
    label: 'Passed',
    ring: 'border-passed/45 text-passed',
    text: 'text-text',
    Icon: CheckIcon,
  },
  failed: {
    label: 'Failed',
    ring: 'border-failed/50 text-failed',
    text: 'text-failed',
    Icon: CrossIcon,
  },
  healed: {
    label: 'Healed',
    ring: 'border-healed/50 text-healed',
    text: 'text-text',
    Icon: PlusRingIcon,
  },
  not_run: {
    label: 'Not run',
    ring: 'border-line-2 text-text-3',
    text: 'text-text-3',
    Icon: DashIcon,
  },
};

/**
 * Numbered steps on a connector (✓✓✓✗): verb, locator, duration; the healed step names the
 * locator it replaced and the failed step shows its error. One step is focused: it is scrolled
 * into view and shows its full text; focus moves with the arrow keys or a click.
 */
export function StepTimeline({
  steps,
  focused,
  onFocus,
}: {
  steps: readonly TimelineStep[];
  focused: number | null;
  onFocus: (index: number) => void;
}) {
  const rows = useRef(new Map<number, HTMLLIElement>());
  useEffect(() => {
    if (focused === null) {
      return;
    }
    rows.current.get(focused)?.scrollIntoView({
      block: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  }, [focused]);

  return (
    <ol aria-label="Steps" className="relative py-2" data-testid="step-timeline">
      {steps.map((step, position) => {
        const style = STEP_STYLE[step.status];
        const { Icon } = style;
        const isFocused = focused === step.index;
        const last = position === steps.length - 1;
        const failed = step.status === 'failed';
        return (
          <li
            key={step.index}
            ref={(node) => {
              if (node === null) {
                rows.current.delete(step.index);
              } else {
                rows.current.set(step.index, node);
              }
            }}
            data-status={step.status}
            className={`step-row relative mx-2 rounded-card ${failed ? 'bg-failed/6' : isFocused ? 'bg-bg-2' : ''}`}
          >
            {last ? null : (
              <span
                aria-hidden
                className="absolute top-9 bottom-[-6px] left-[25px] w-px bg-line-2"
              />
            )}
            <button
              type="button"
              aria-current={isFocused ? 'step' : undefined}
              onClick={() => {
                onFocus(step.index);
              }}
              onKeyDown={(event) => {
                const next =
                  event.key === 'ArrowDown'
                    ? steps[position + 1]
                    : event.key === 'ArrowUp'
                      ? steps[position - 1]
                      : undefined;
                if (next !== undefined) {
                  event.preventDefault();
                  onFocus(next.index);
                  rows.current.get(next.index)?.querySelector('button')?.focus();
                }
              }}
              className="flex w-full items-center gap-3 rounded-card py-2 pr-3 pl-3 text-left"
            >
              <span
                className={`relative z-10 grid size-[26px] shrink-0 place-items-center rounded-full border bg-bg-1 ${style.ring}`}
              >
                <Icon aria-hidden className="size-3.5" strokeWidth={2.3} />
                <span className="sr-only">{style.label}: </span>
              </span>
              <span className="w-5 shrink-0 text-right font-mono text-mono text-text-3 tabular-nums">
                {String(step.index + 1)}
              </span>
              <span className={`min-w-0 flex-1 truncate font-mono text-mono ${style.text}`}>
                <span className={`font-medium ${failed ? 'text-failed' : 'text-text'}`}>
                  {step.verb}
                </span>
                <span className={failed ? 'text-text' : 'text-text-2'}> {step.target}</span>
                {step.value === null ? null : <span className="text-text-3"> · {step.value}</span>}
              </span>
              <span
                className={`shrink-0 font-mono text-mono tabular-nums ${failed ? 'text-failed' : 'text-text-3'}`}
              >
                {step.durationMs === null ? '' : formatStepTime(step.durationMs)}
              </span>
            </button>
            {step.healedFrom === null ? null : (
              <p className="-mt-1 pb-2 pl-[76px] font-mono text-mono text-healed">
                healed · was {step.healedFrom}
              </p>
            )}
            <Presence show={isFocused && !failed && longStep(step)} className="pr-4 pb-2 pl-[76px]">
              <p className="font-mono text-mono break-all text-text-2">
                {step.verb} {step.target}
                {step.value === null ? '' : ` · ${step.value}`}
              </p>
            </Presence>
            {step.error === null ? null : (
              <pre
                data-testid="step-error"
                className="mr-3 mb-3 ml-[76px] overflow-x-auto rounded-card bg-failed/10 px-4 py-3 font-mono text-[13px] leading-5 whitespace-pre-wrap text-text"
              >
                {step.error}
              </pre>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Rows cut long locators short; focusing such a step shows it in full. */
function longStep(step: TimelineStep): boolean {
  return `${step.verb} ${step.target} ${step.value ?? ''}`.length > 56;
}

/** "640 ms", "5.00 s" (two decimals once it reaches seconds, as the timeline aligns them). */
function formatStepTime(ms: number): string {
  return ms < 1000 ? seconds(ms) : `${(ms / 1000).toFixed(2)} s`;
}
