import type { ReactNode } from 'react';
import type { ServiceRow } from '../engine/run-state';
import { SERVICE_STYLE, STATUS_STYLE, type DisplayStatus } from '../ui/status-style';

/** Flat panel: header (title + right slot) over a body. */
export function Panel({
  title,
  titleId,
  right,
  children,
  className,
  bodyClassName,
}: {
  title: ReactNode;
  titleId?: string | undefined;
  right?: ReactNode;
  children: ReactNode;
  className?: string | undefined;
  bodyClassName?: string | undefined;
}) {
  return (
    <section
      aria-labelledby={titleId}
      className={`flex min-w-0 flex-col rounded-panel border border-line bg-bg-1 ${className ?? ''}`}
    >
      <header className="flex min-h-11 shrink-0 items-center justify-between gap-3 border-b border-line px-4">
        <h2 id={titleId} className="flex items-center gap-2 text-[14px] leading-5 font-semibold">
          {title}
        </h2>
        {right}
      </header>
      <div className={`min-h-0 ${bodyClassName ?? ''}`}>{children}</div>
    </section>
  );
}

/** Section label: 11/14 uppercase. */
export function SectionLabel({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2 id={id} className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
      {children}
    </h2>
  );
}

export function Tag({ children, mono = false }: { children: ReactNode; mono?: boolean }) {
  return (
    <span
      className={`inline-flex h-6 items-center rounded-chip bg-bg-3 px-2 whitespace-nowrap text-text-2 ${mono ? 'font-mono text-mono' : 'text-small'}`}
    >
      {children}
    </span>
  );
}

/** Status glyph in its colour; the word is the accessible name unless `decorative`. */
export function StatusIcon({
  status,
  className,
  decorative = false,
}: {
  status: DisplayStatus;
  className?: string;
  decorative?: boolean;
}) {
  const style = STATUS_STYLE[status];
  const { Icon } = style;
  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : style.label}
      aria-hidden={decorative ? true : undefined}
      className={`status-colour inline-grid shrink-0 place-items-center ${style.text} ${className ?? ''}`}
    >
      <Icon className={`size-3.5 ${style.spins ? 'animate-spin' : ''}`} strokeWidth={2.2} />
    </span>
  );
}

/** Glyph + word on a 14% tint. */
export function StatusChip({ status, children }: { status: DisplayStatus; children?: ReactNode }) {
  const style = STATUS_STYLE[status];
  const { Icon } = style;
  return (
    <span
      className={`status-colour inline-flex h-6 items-center gap-1.5 rounded-chip px-2 text-small font-semibold ${style.chip} ${style.text}`}
    >
      <Icon
        aria-hidden
        className={`size-3.5 ${style.spins ? 'animate-spin' : ''}`}
        strokeWidth={2.2}
      />
      {children ?? style.label}
    </span>
  );
}

/** Dot + name + state word + mono URL. */
export function ServiceChip({ service }: { service: ServiceRow }) {
  const style = SERVICE_STYLE[service.status];
  return (
    <li className="flex h-8 items-center gap-2 rounded-control border border-line-2 bg-bg-1 px-3 text-small">
      <span
        aria-hidden
        className={`status-dot size-2 rounded-full ${style.dot} ${service.status === 'starting' ? 'animate-pulse-soft' : ''}`}
      />
      <span className="font-semibold text-text">{service.name}</span>
      <span className={`status-colour ${style.text}`}>{style.label}</span>
      {service.url === undefined ? null : (
        <span className="font-mono text-mono text-text-2">{hostOf(service.url)}</span>
      )}
    </li>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A labelled dot for status lines (provider and engine state). */
export function Dot({ className }: { className: string }) {
  return <span aria-hidden className={`status-dot size-2 shrink-0 rounded-full ${className}`} />;
}

const TONE_CHIP = {
  neutral: 'bg-bg-3 text-text-2',
  accent: 'bg-accent/14 text-accent',
  passed: 'bg-passed/14 text-passed',
  warn: 'bg-warn/14 text-warn',
  failed: 'bg-failed/14 text-failed',
} as const;

/** A 22 px state chip in a tone (first-run cards, decision chips); words carry the meaning. */
export function ToneChip({
  tone,
  icon,
  children,
  testId,
}: {
  tone: keyof typeof TONE_CHIP;
  icon?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <span
      className={`status-colour inline-flex h-[22px] items-center gap-1.5 rounded-chip px-2 text-small font-semibold whitespace-nowrap ${TONE_CHIP[tone]}`}
      data-testid={testId}
    >
      {icon}
      {children}
    </span>
  );
}

/**
 * A 6 px progress bar that moves by `scaleX` only. `time`: byte or tick progress, linear between
 * updates; `step`: discrete steps that settle with ease-out (DESIGN.md "Motion used in Phase 7").
 */
export function ProgressBar({
  fraction,
  label,
  valueNow,
  valueMax = 100,
  tone = 'accent',
  motion = 'time',
}: {
  fraction: number;
  label: string;
  valueNow?: number | undefined;
  valueMax?: number;
  tone?: 'accent' | 'failed';
  motion?: 'time' | 'step';
}) {
  const clamped = Math.min(1, Math.max(0, fraction));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={valueMax}
      aria-valuenow={valueNow}
      className="h-1.5 overflow-hidden rounded-full bg-bg-3"
    >
      <span
        className={`block h-full rounded-full ${motion === 'time' ? 'progress-fill' : 'step-fill'} ${tone === 'failed' ? 'bg-failed' : 'bg-accent'}`}
        style={{ transform: `scaleX(${clamped.toFixed(4)})` }}
      />
    </div>
  );
}
