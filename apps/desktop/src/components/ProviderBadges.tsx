import type { EndpointLocality } from '../engine/provider-types';
import { LOCALITY_LABEL, type StatusTone } from '../ui/providers';
import { CloudIcon, CpuIcon, LinkIcon } from './icons';

const BADGE_STYLE: Record<EndpointLocality, string> = {
  local: 'border-line-2 text-text-2',
  'user-trusted': 'border-line-2 text-text-2',
  cloud: 'border-warn/50 text-warn',
};

const BADGE_ICON = { local: CpuIcon, 'user-trusted': LinkIcon, cloud: CloudIcon } as const;

/**
 * Locality badge: "Local" (neutral outline), "User-trusted endpoint" (neutral outline) or
 * "Cloud model" (warn outline). Always icon + word.
 */
export function LocalityBadge({
  locality,
  detail,
  testId,
}: {
  locality: EndpointLocality;
  /** Appended after a middle dot, e.g. the provider name. */
  detail?: string | undefined;
  testId?: string;
}) {
  const Icon = BADGE_ICON[locality];
  return (
    <span
      data-testid={testId}
      className={`status-colour inline-flex h-6 shrink-0 items-center gap-1.5 rounded-chip border px-2 text-small font-semibold whitespace-nowrap ${BADGE_STYLE[locality]}`}
    >
      <Icon className="size-3.5" strokeWidth={2} />
      {LOCALITY_LABEL[locality]}
      {detail === undefined ? null : <span className="font-normal">· {detail}</span>}
    </span>
  );
}

const DOT_FILL: Record<StatusTone, string> = {
  passed: 'bg-passed',
  failed: 'bg-failed',
  warn: 'bg-warn',
  idle: '',
};

/**
 * Connection dot: filled in the status colour when there is a state to report, a hollow ring when
 * there is none yet. It always sits next to a word.
 */
export function ConnectionDot({ tone, className }: { tone: StatusTone; className?: string }) {
  return tone === 'idle' ? (
    <span
      aria-hidden
      className={`size-2 shrink-0 rounded-full border-[1.5px] border-text-3 ${className ?? ''}`}
    />
  ) : (
    <span
      aria-hidden
      className={`status-dot size-2 shrink-0 rounded-full ${DOT_FILL[tone]} ${className ?? ''}`}
    />
  );
}

/** Text colour that goes with a tone, for the status word. */
export const TONE_TEXT: Record<StatusTone, string> = {
  passed: 'text-text-2',
  failed: 'text-failed',
  warn: 'text-warn',
  idle: 'text-text-3',
};
