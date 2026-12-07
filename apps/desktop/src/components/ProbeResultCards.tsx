import type { ProbeDecision } from '../engine/run-store';
import { CheckIcon, ClockIcon, DashIcon, InfoIcon } from './icons';

const RESULT: Readonly<
  Record<ProbeDecision, { title: string; Icon: typeof CheckIcon; tone: string; records: string }>
> = {
  authorised: {
    title: 'Probes authorised for this run',
    Icon: CheckIcon,
    tone: 'text-passed',
    records: 'The run accepted the answer. The probe summary records what was probed.',
  },
  declined: {
    title: 'Not this run',
    Icon: DashIcon,
    tone: 'text-text-2',
    records: 'You declined probes for this origin. The probe summary records the outcome.',
  },
  no_longer_pending: {
    title: 'No longer pending',
    Icon: InfoIcon,
    tone: 'text-text-2',
    records: 'The run no longer waited for this answer. The probe summary records the outcome.',
  },
  withdrawn: {
    title: 'Not answered before probing started',
    Icon: ClockIcon,
    tone: 'text-warn',
    records: 'The question was withdrawn. The probe summary records the outcome.',
  },
};

/** What happened to each probe question answered or closed in this view (the result cards). */
export function ProbeResultCards({
  results,
}: {
  results: readonly { origin: string; outcome: ProbeDecision }[];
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
