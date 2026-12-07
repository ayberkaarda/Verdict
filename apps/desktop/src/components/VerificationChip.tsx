import type { FindingVerification } from '../engine/audit-types';
import type { Severity } from '../engine/history-types';
import { fixed2 } from '../ui/security';
import { SEVERITY_LABEL } from '../ui/status-style';
import { VERIFICATION_STYLE } from '../ui/verification-style';
import { CrossIcon, DashIcon, WarningIcon } from './icons';

/** Verification state as glyph + word (+ verified confidence) on its chip, 22 px high. */
export function VerificationChip({
  verification,
  confidence,
}: {
  verification: FindingVerification;
  /** The verified confidence, shown for LLM-verified and rejected findings. */
  confidence?: number | null | undefined;
}) {
  const style = VERIFICATION_STYLE[verification];
  const { Icon } = style;
  const value =
    style.withConfidence && confidence !== null && confidence !== undefined
      ? ` ${fixed2(confidence)}`
      : '';
  return (
    <span
      title={style.meaning}
      data-verification={verification}
      className={`status-colour inline-flex h-[22px] items-center gap-1.5 rounded-chip border px-2 text-[11px] leading-[14px] font-semibold whitespace-nowrap tabular-nums ${style.chip}`}
    >
      <Icon aria-hidden className="size-3 shrink-0" strokeWidth={2.2} />
      {style.label}
      {value}
    </span>
  );
}

const SEVERITY_CHIP: Readonly<Record<Severity, string>> = {
  critical: 'bg-failed/14 text-failed',
  high: 'bg-failed/14 text-failed',
  medium: 'bg-flaky/14 text-flaky',
  low: 'bg-bg-3 text-text-2',
};

/** Severity as glyph + word on its status tint (detail header). */
export function SeverityChip({ severity }: { severity: Severity }) {
  const Glyph =
    severity === 'critical' || severity === 'high'
      ? CrossIcon
      : severity === 'medium'
        ? WarningIcon
        : DashIcon;
  return (
    <span
      className={`inline-flex h-6 items-center gap-1.5 rounded-chip px-2 text-small font-semibold ${SEVERITY_CHIP[severity]}`}
    >
      <Glyph aria-hidden className="size-3.5" strokeWidth={2.2} />
      {SEVERITY_LABEL[severity]}
    </span>
  );
}

/** A neutral mono tag with a hairline border (rule id, source). */
export function MonoTag({ children }: { children: string }) {
  return (
    <span className="inline-flex h-6 items-center rounded-chip border border-line-2 px-2 font-mono text-[11px] leading-4 whitespace-nowrap text-text-2">
      {children}
    </span>
  );
}
