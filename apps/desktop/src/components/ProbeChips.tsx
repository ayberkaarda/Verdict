import type { SVGProps } from 'react';
import type { ChipStyle, ProbeGlyph } from '../ui/probes';
import type { SecuritySource } from '../ui/security';
import {
  CheckIcon,
  ClockIcon,
  CodeIcon,
  CrosshairIcon,
  DashIcon,
  GlobeIcon,
  PackageIcon,
  SlashCircleIcon,
  WarningIcon,
} from './icons';

function Glyph({ glyph, ...props }: { glyph: ProbeGlyph } & SVGProps<SVGSVGElement>) {
  switch (glyph) {
    case 'check':
      return <CheckIcon {...props} />;
    case 'dash':
      return <DashIcon {...props} />;
    case 'clock':
      return <ClockIcon {...props} />;
    case 'slash':
      return <SlashCircleIcon {...props} />;
    case 'triangle':
      return <WarningIcon {...props} />;
    case 'dot':
      return (
        <span
          aria-hidden
          className="mx-[3px] size-1.5 shrink-0 animate-pulse-soft rounded-full bg-current"
        />
      );
    case 'circle':
      return (
        <span aria-hidden className="mx-[2px] size-2 shrink-0 rounded-full border border-current" />
      );
  }
}

/**
 * A 22 px state chip: glyph and word, never colour alone (origin authorisation and probe status,
 * DESIGN.md "Shared glyph and source vocabulary").
 */
export function ProbeChip({
  style,
  label,
  testId,
}: {
  style: ChipStyle;
  /** Overrides the style's word (`Incomplete · deadline`). */
  label?: string | undefined;
  testId?: string | undefined;
}) {
  return (
    <span
      data-testid={testId}
      className={`status-colour inline-flex h-[22px] items-center gap-1.5 rounded-chip border px-2 text-[11px] leading-[14px] font-semibold whitespace-nowrap ${style.chip}`}
    >
      <Glyph glyph={style.glyph} aria-hidden className="size-3 shrink-0" strokeWidth={2.2} />
      {label ?? style.label}
    </span>
  );
}

const SOURCE_BADGE: Readonly<Record<SecuritySource, { label: string; Icon: typeof CodeIcon }>> = {
  sast: { label: 'SAST', Icon: CodeIcon },
  crawl: { label: 'Crawl', Icon: GlobeIcon },
  probe: { label: 'Probe', Icon: CrosshairIcon },
  audit: { label: 'Audit', Icon: PackageIcon },
};

/** The 18 px source badge at the start of a finding row's second line. */
export function SourceBadge({ source }: { source: SecuritySource }) {
  const { label, Icon } = SOURCE_BADGE[source];
  return (
    <span
      data-source={source}
      className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-chip border border-line-2 px-1.5 font-sans text-[11px] leading-[14px] font-semibold text-text-2"
    >
      <Icon aria-hidden className="size-[11px] shrink-0" strokeWidth={2.2} />
      {label}
    </span>
  );
}

/** `GET`, `POST logout`: a mono method tag on bg-3. */
export function MethodTag({ children }: { children: string }) {
  return (
    <span className="inline-flex h-5 items-center rounded-chip bg-bg-3 px-1.5 font-mono text-[11px] leading-4 font-semibold whitespace-nowrap text-text-2">
      {children}
    </span>
  );
}
