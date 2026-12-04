import type { FindingSource, PatchStatus, Severity } from '../engine/history-types';
import { PATCH_STYLE, SOURCE_LABEL, SOURCE_TITLE } from '../ui/findings';
import { SEVERITY_LABEL, SEVERITY_TEXT } from '../ui/status-style';
import { CrossIcon, DashIcon, WarningIcon } from './icons';

/** Where a finding came from: catalog, llm, runner, … as a neutral mono tag with a tooltip. */
export function SourceBadge({ source }: { source: FindingSource }) {
  return (
    <span
      title={SOURCE_TITLE[source]}
      data-source={source}
      className="inline-flex h-5 items-center rounded-chip border border-line-2 px-1.5 font-mono text-[11px] leading-4 whitespace-nowrap text-text-2"
    >
      <span className="sr-only">Source: </span>
      {SOURCE_LABEL[source]}
    </span>
  );
}

/** `applies` / `does_not_apply` / `rejected` / `none` as glyph + words on a tint. */
export function PatchStatusBadge({
  status,
  compact = false,
}: {
  status: PatchStatus;
  compact?: boolean;
}) {
  const style = PATCH_STYLE[status];
  const { Icon } = style;
  return (
    <span
      data-testid="patch-status"
      data-status={status}
      className={`inline-flex items-center gap-1.5 rounded-chip font-semibold whitespace-nowrap ${style.chip} ${style.text} ${compact ? 'h-5 px-1.5 text-[11px]' : 'h-6 px-2 text-small'}`}
    >
      <Icon aria-hidden className="size-3.5" strokeWidth={2.2} />
      {compact ? <span className="sr-only">Patch: </span> : null}
      {style.label}
    </span>
  );
}

/** Severity as glyph + word in its colour (critical/high = failed, medium = flaky). */
export function SeverityLabel({ severity }: { severity: Severity }) {
  const Glyph =
    severity === 'critical' || severity === 'high'
      ? CrossIcon
      : severity === 'medium'
        ? WarningIcon
        : DashIcon;
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-small font-semibold ${SEVERITY_TEXT[severity]}`}
    >
      <Glyph aria-hidden className="size-3.5 shrink-0" strokeWidth={2.2} />
      {SEVERITY_LABEL[severity]}
    </span>
  );
}
