import type { ProbeOutcome } from '../ui/probe-answer';
import { CheckIcon, ClockIcon, DashIcon } from './icons';

const RESULT: Readonly<
  Record<ProbeOutcome, { title: string; Icon: typeof CheckIcon; tone: string; records: string }>
> = {
  authorised: {
    title: 'Probes authorised for this run',
    Icon: CheckIcon,
    tone: 'text-passed',
    records: 'The summary records it as answered; probing starts after the scan.',
  },
  declined: {
    title: 'Not probed in this run',
    Icon: DashIcon,
    tone: 'text-text-2',
    records: 'The summary records it as declined. Nothing is sent to it.',
  },
  withdrawn: {
    title: 'Not probed: not answered in time',
    Icon: ClockIcon,
    tone: 'text-warn',
    records: 'The summary records it as not answered. The next Deep run asks again.',
  },
};

/** What happened to each probe question answered or closed in this view (the result cards). */
export function ProbeResultCards({
  results,
}: {
  results: readonly { origin: string; outcome: ProbeOutcome }[];
}) {
  return (
    <ul
      className="mt-4 flex flex-wrap gap-3"
      aria-label="Probe authorisation"
      data-testid="probe-results"
    >
      {results.map(({ origin, outcome }) => {
        const { title, Icon, tone, records } = RESULT[outcome];
        return (
          <li
            key={origin}
            className="min-w-0 flex-[1_1_320px] rounded-card border border-line bg-bg-1 px-4 py-3"
            data-outcome={outcome}
          >
            <p className={`flex items-center gap-2 text-small font-semibold ${tone}`}>
              <Icon aria-hidden className="size-3.5 shrink-0" strokeWidth={2.2} />
              {title}
            </p>
            <p className="mt-1 truncate font-mono text-mono text-text">{origin}</p>
            <p className="mt-0.5 text-small text-text-3">{records}</p>
          </li>
        );
      })}
    </ul>
  );
}
