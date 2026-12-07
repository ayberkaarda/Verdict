import { useMemo, useState } from 'react';
import type { AuditStatus } from '../engine/audit-types';
import type { RunState } from '../engine/run-state';
import { ViewTransition } from '../motion/ViewTransition';
import { probeCardView, probeFindingFacts } from '../ui/probes';
import {
  type FindingsLoad,
  type SecurityFindingInfo,
  type SeverityFilter,
  type SourceFilter,
  type StateFilter,
  auditBlockState,
  auditShortState,
  filterRows,
  partialSecurity,
  probesIncomplete,
  securityMarkedPartial,
  penaltyLines,
  resolveSelection,
  securityCounts,
  securityPenalty,
  securityRows,
  securityState,
  unverifiedReason,
} from '../ui/security';
import { DependencyAuditBlock } from './DependencyAuditBlock';
import { ProbeSummaryCard } from './ProbeSummaryCard';
import { SecurityFindingDetail } from './SecurityFindingDetail';
import { SecurityFindingList } from './SecurityFindingList';
import { SecuritySummaryStrip } from './SecuritySummaryStrip';

/** SCANNING's duration from its phase events, when it ran. */
function scanDuration(run: RunState): number | null {
  const phase = run.phases.scanning;
  if (phase?.status !== 'done' || phase.startedMs === undefined || phase.endedMs === undefined) {
    return null;
  }
  return Math.max(0, phase.endedMs - phase.startedMs);
}

/**
 * RunView › Security (DESIGN.md "RunView › Security section"): the summary strip, the findings
 * with filters and a detail panel, and the dependency audit block.
 */
export function SecuritySection({
  run,
  stored,
  load = { status: 'ready' },
  auditStatus,
  onConsent,
  projectFolder,
}: {
  run: RunState;
  /** Stored findings of the run, once loaded. */
  stored: readonly SecurityFindingInfo[] | undefined;
  /** Whether `stored` is the complete list, still loading, or could not be read. */
  load?: FindingsLoad | undefined;
  /** The project's audit status, when the project folder is known. */
  auditStatus?: AuditStatus | undefined;
  /** Opens the consent dialog for the run's project; absent when its folder is not identified. */
  onConsent?: (() => void) | undefined;
  /** The run's own project folder, when this window knows it ("Authorise on the next run"). */
  projectFolder?: string | undefined;
}) {
  const rows = useMemo(
    () => securityRows(run.findings, stored, run.score),
    [run.findings, stored, run.score],
  );
  const counts = useMemo(() => securityCounts(rows), [rows]);
  const [severity, setSeverity] = useState<SeverityFilter>('all');
  const [source, setSource] = useState<SourceFilter>('all');
  const [stateFilter, setStateFilter] = useState<StateFilter>('open');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const shown = useMemo(
    () => filterRows(rows, { severity, state: stateFilter, query, source }),
    [rows, severity, stateFilter, query, source],
  );

  const complete = load.status === 'ready';
  const scanner = run.summary?.scanner;
  const state = securityState(run, run.startedAt + run.lastEventMs, complete ? rows.length : null);
  const table = penaltyLines(run.score);
  const audit = auditBlockState(scanner, { mode: run.mode, attach: run.target.kind === 'attach' });
  // The detail follows the filters: a row they hide is never shown as selected.
  const selected = resolveSelection(shown, picked);
  const sast = scanner?.sast.status === 'not_run' ? null : 'SAST';
  const deep = run.mode === 'deep';
  const scope = [
    sast,
    deep ? 'crawl responses' : null,
    deep ? 'probes' : null,
    auditShortState(audit),
  ]
    .filter((part) => part !== null)
    .join(' · ');
  const advisories = rows.filter((row) => row.source === 'audit');
  // Deep runs: the probe summary card, and the Source group with badges in the list.
  const probeView = probeCardView(run, run.lastEventMs, complete ? rows : null);

  return (
    <div className="space-y-4" data-testid="security-section">
      {probeView === null ? null : (
        <ProbeSummaryCard view={probeView} projectFolder={projectFolder} />
      )}
      <SecuritySummaryStrip
        state={state}
        penalty={securityPenalty(run.score)}
        counted={table?.pairs ?? null}
        partial={partialSecurity(run.score)}
        markedPartial={securityMarkedPartial(run.score)}
        probesIncomplete={probesIncomplete(run.score)}
        counts={complete ? counts : null}
        unverifiedNote={unverifiedReason(run)}
        scanner={scanner}
        scanMs={scanDuration(run)}
        audit={audit}
        {...(scanner?.probes === undefined
          ? {}
          : {
              probeUnverified: complete
                ? rows.filter((row) => row.source === 'probe' && row.verification === 'unverified')
                    .length
                : null,
            })}
      />
      <div className="grid items-start gap-4 min-[1180px]:grid-cols-[minmax(0,1fr)_500px]">
        <div className="min-w-0 space-y-4">
          <SecurityFindingList
            rows={shown}
            total={rows.length}
            load={load}
            counts={counts}
            scope={scope}
            severity={severity}
            state={stateFilter}
            query={query}
            selectedId={selected?.id ?? null}
            onSeverity={setSeverity}
            onState={setStateFilter}
            onQuery={setQuery}
            onSelect={setPicked}
            {...(deep ? { source, onSource: setSource, probes: true } : {})}
          />
          <DependencyAuditBlock
            state={audit}
            audit={scanner?.audit}
            status={auditStatus}
            advisories={advisories}
            load={load}
            onConsent={onConsent}
          />
        </div>
        <section
          aria-label="Finding detail"
          className="overflow-hidden rounded-panel border border-line bg-bg-1 min-[1180px]:sticky min-[1180px]:top-4"
        >
          {selected === null ? (
            <p className="px-[18px] py-6 text-small text-text-3">
              {state.kind === 'scanning'
                ? 'Findings appear here as the scan reports them.'
                : load.status === 'loading'
                  ? 'Loading the stored findings…'
                  : load.status === 'error'
                    ? 'The stored findings could not be read.'
                    : rows.length === 0
                      ? 'Nothing to show: the scanner reported no security findings.'
                      : 'No finding matches these filters.'}
            </p>
          ) : (
            <ViewTransition viewKey={selected.id}>
              <SecurityFindingDetail
                row={selected}
                runId={run.runId}
                probe={selected.source === 'probe' ? probeFindingFacts(run, selected) : null}
              />
            </ViewTransition>
          )}
        </section>
      </div>
    </div>
  );
}
