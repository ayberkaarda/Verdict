import type { ReactNode } from 'react';
import type { ScannerSummary } from '../engine/audit-types';
import { clock, scoreText } from '../ui/format';
import {
  type AuditBlockState,
  type SecurityCounts,
  type SecurityState,
  fixed2,
  partialText,
  ruleFamilies,
} from '../ui/security';
import { BAND_FILL, scoreBand } from '../ui/status-style';

function Cell({
  value,
  label,
  note,
  valueClass = 'text-text',
  children,
}: {
  value: ReactNode;
  label: string;
  note?: string | undefined;
  valueClass?: string;
  children?: ReactNode;
}) {
  return (
    <div className="min-w-0 border-line px-4 py-3 [&:not(:first-child)]:border-l">
      <p className={`text-[24px] leading-7 font-semibold tabular-nums ${valueClass}`}>{value}</p>
      <p className="mt-1 text-small text-text-2">{label}</p>
      {note === undefined ? null : <p className="mt-0.5 text-small text-text-3">{note}</p>}
      {children}
    </div>
  );
}

/**
 * One panel of counters over the security section (DESIGN.md "SecuritySummaryStrip"): the
 * sub-score with its penalty, what counted, what did not, what the scan covered and the audit.
 * Every number is recorded data (the scorer's breakdown, the scanner summary, the loaded
 * findings); what was not recorded or has not loaded shows a dash, never a zero.
 */
export function SecuritySummaryStrip({
  state,
  penalty,
  counted,
  partial,
  counts,
  unverifiedNote,
  scanner,
  scanMs,
  audit,
  probeUnverified,
  markedPartial = partial !== null,
  probesIncomplete = false,
}: {
  state: SecurityState;
  /** The scorer's penalty (or the stored sub-score's complement); null when n/a. */
  penalty: number | null;
  /** Counted rule-and-target pairs from the scorer's breakdown; null when not recorded. */
  counted: number | null;
  /** Unverified high or critical findings marking the sub-score partial; null when it is not. */
  partial: number | null;
  /** Counts over the loaded findings; null while they load or could not be read. */
  counts: SecurityCounts | null;
  /** Why findings stayed unverified, when the run recorded it. */
  unverifiedNote: string | null;
  scanner: ScannerSummary | undefined;
  /** SCANNING's duration, when it ran. */
  scanMs: number | null;
  audit: AuditBlockState;
  /**
   * Deep runs: unverified probe findings (recorded verification of the loaded findings), added to
   * the scanner's own count; null while the findings load. Absent for runs without probes.
   */
  probeUnverified?: number | null | undefined;
  /** The scorer's breakdown marks the sub-score partial, for any recorded reason. */
  markedPartial?: boolean | undefined;
  /** The breakdown records that probes did not finish. */
  probesIncomplete?: boolean | undefined;
}) {
  const scored = state.kind === 'scored' ? state.value : null;
  const band = scoreBand(scored);
  const files = scanner?.sast.filesScanned ?? 0;
  const skipped = scanner?.sast.filesSkipped ?? 0;
  const families = scanner === undefined ? 0 : ruleFamilies(scanner);
  const headers = scanner?.headers.status;
  const covered = [
    skipped === 0 ? null : `${skipped.toLocaleString('en-US')} skipped`,
    headers === 'completed'
      ? 'response headers checked'
      : headers === 'incomplete'
        ? 'response headers incomplete'
        : null,
    scanMs === null ? null : clock(scanMs),
  ].filter((part): part is string => part !== null);
  const scannerUnverified = scanner?.verification.unverified ?? counts?.unverified ?? null;
  const unverified =
    probeUnverified === undefined || scanner === undefined
      ? scannerUnverified
      : probeUnverified === null || scannerUnverified === null
        ? null
        : scannerUnverified + probeUnverified;
  const rejected = scanner?.verification.rejected ?? counts?.rejected ?? null;
  const auditValue =
    audit.kind === 'ran' ? audit.chip : audit.kind === 'failed' ? 'Failed' : 'Not run';
  return (
    <section
      aria-label="Security summary"
      data-testid="security-summary"
      className="grid grid-cols-[repeat(auto-fit,minmax(128px,1fr))] overflow-hidden rounded-panel border border-line bg-bg-1"
    >
      <div className="min-w-0 px-4 py-3">
        <p className="flex items-center gap-2 text-small text-text-2">
          Security sub-score
          {scored !== null && markedPartial ? (
            <span
              className="inline-flex h-[18px] items-center rounded-chip bg-warn/14 px-1.5 text-[11px] font-semibold text-warn"
              data-testid="security-partial"
            >
              Partial
            </span>
          ) : null}
        </p>
        <p className="mt-1 flex items-baseline gap-2">
          <span
            className={`text-[24px] leading-7 font-semibold tabular-nums ${scored === null ? 'text-text-3' : 'text-text'}`}
          >
            {scored === null ? (state.kind === 'scanning' ? 'scanning' : 'n/a') : scoreText(scored)}
          </span>
          {scored === null || penalty === null ? null : (
            <span className="text-small text-text-2">
              penalty <span className="font-mono">{fixed2(penalty)}</span>
            </span>
          )}
        </p>
        <div aria-hidden className="mt-2 h-1 overflow-hidden rounded-full bg-bg-3">
          {scored === null ? null : (
            <div
              className={`bar-fill bar-grow h-full rounded-full ${BAND_FILL[band]}`}
              style={{ transform: `scaleX(${String(scored)})` }}
            />
          )}
        </div>
        {scored === null || !probesIncomplete ? null : (
          <p className="mt-1.5 text-small text-warn">Partial: probes did not finish</p>
        )}
        {scored === null || partial === null ? null : (
          <p className="mt-1.5 text-small text-warn">{partialText(partial)}</p>
        )}
      </div>
      <Cell
        value={counted === null ? '–' : String(counted)}
        valueClass={counted === null ? 'text-text-3' : 'text-text'}
        label="counted in the score"
        note={counted === null ? 'not recorded for this run' : 'deterministic or verified ≥ 0.8'}
      />
      <Cell
        value={unverified === null ? '–' : String(unverified)}
        valueClass={unverified !== null && unverified > 0 ? 'text-warn' : 'text-text-3'}
        label="unverified, not counted"
        note={
          unverified === null
            ? 'not recorded for this run'
            : unverified === 0
              ? 'nothing waits for verification'
              : (unverifiedNote ?? undefined)
        }
      />
      <Cell
        value={rejected === null ? '–' : String(rejected)}
        valueClass={rejected !== null && rejected > 0 ? 'text-text' : 'text-text-3'}
        label="rejected by verification"
        note="kept for review"
      />
      <Cell
        value={
          scanner === undefined || scanner.sast.status === 'not_run'
            ? '–'
            : files.toLocaleString('en-US')
        }
        label={
          scanner === undefined
            ? 'no scanner record'
            : scanner.sast.status === 'not_run'
              ? 'no project folder scanned'
              : `files scanned, ${String(families)} rule ${families === 1 ? 'family' : 'families'}`
        }
        note={covered.length === 0 ? undefined : covered.join(' · ')}
      />
      <Cell
        value={auditValue}
        valueClass={audit.kind === 'ran' ? 'text-warn' : 'text-text-3'}
        label="dependency audit"
        note={audit.kind === 'ran' ? 'deterministic, counted' : 'not counted, score unaffected'}
      />
    </section>
  );
}
