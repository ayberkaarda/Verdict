import type { ReactNode } from 'react';
import type { ScannerSummary } from '../engine/audit-types';
import { clock, scoreText } from '../ui/format';
import {
  type AuditBlockState,
  type SecurityCounts,
  type SecurityState,
  fixed2,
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
 */
export function SecuritySummaryStrip({
  state,
  penalty,
  counts,
  unverifiedNote,
  scanner,
  crawlResponses,
  scanMs,
  audit,
}: {
  state: SecurityState;
  penalty: number;
  counts: SecurityCounts;
  unverifiedNote: string;
  scanner: ScannerSummary | undefined;
  crawlResponses: number;
  /** SCANNING's duration, when it ran. */
  scanMs: number | null;
  audit: AuditBlockState;
}) {
  const scored = state.kind === 'scored' ? state.value : null;
  const band = scoreBand(scored);
  const files = scanner?.sast.filesScanned ?? 0;
  const families = scanner === undefined ? 0 : ruleFamilies(scanner);
  const covered = [
    scanner?.headers.status === 'not_run'
      ? null
      : `plus ${String(crawlResponses)} crawl ${crawlResponses === 1 ? 'response' : 'responses'}`,
    scanMs === null ? null : clock(scanMs),
  ].filter((part): part is string => part !== null);
  const auditValue =
    audit.kind === 'ran' ? audit.chip : audit.kind === 'failed' ? 'Failed' : 'Not run';
  return (
    <section
      aria-label="Security summary"
      data-testid="security-summary"
      className="grid grid-cols-[repeat(auto-fit,minmax(128px,1fr))] overflow-hidden rounded-panel border border-line bg-bg-1"
    >
      <div className="min-w-0 px-4 py-3">
        <p className="text-small text-text-2">Security sub-score</p>
        <p className="mt-1 flex items-baseline gap-2">
          <span
            className={`text-[24px] leading-7 font-semibold tabular-nums ${scored === null ? 'text-text-3' : 'text-text'}`}
          >
            {scored === null ? (state.kind === 'scanning' ? 'scanning' : 'n/a') : scoreText(scored)}
          </span>
          {scored === null ? null : (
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
      </div>
      <Cell
        value={String(counts.counted)}
        label="counted in the score"
        note="deterministic or verified ≥ 0.8"
      />
      <Cell
        value={String(counts.unverified)}
        valueClass={counts.unverified > 0 ? 'text-warn' : 'text-text-3'}
        label="unverified, not counted"
        note={counts.unverified > 0 ? unverifiedNote : 'nothing waits for verification'}
      />
      <Cell
        value={String(counts.rejected)}
        valueClass={counts.rejected > 0 ? 'text-text' : 'text-text-3'}
        label="rejected by verification"
        note="kept for review"
      />
      <Cell
        value={scanner?.sast.status === 'not_run' ? '–' : files.toLocaleString('en-US')}
        label={
          scanner?.sast.status === 'not_run'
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
