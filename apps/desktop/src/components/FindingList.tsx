import { useId } from 'react';
import type { FindingInfo, FindingSource, PatchStatus, Severity } from '../engine/history-types';
import type { FindingSummary } from '../engine/run-events';
import { SOURCE_LABEL } from '../ui/findings';
import { PatchStatusBadge, SeverityLabel, SourceBadge } from './FindingBadges';
import { CodeIcon } from './icons';
import { Panel } from './primitives';

/** One finding as the run view lists it. */
export interface FindingRow {
  id: string;
  severity: Severity;
  title: string;
  source: FindingSource | undefined;
  target: string | null;
  resultId: string | null;
  /** `file:line:column`, `unknown`, or not reported. */
  location: string | undefined;
  patchStatus: PatchStatus | undefined;
}

/** Sources that diagnose a failure and so name a source location (or "location unknown"). */
const LOCATED = new Set<FindingSource | undefined>(['catalog', 'llm']);

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * The run's findings: stored ones when the engine has them, else those its events reported, with
 * the event's location (stored findings carry none) merged in by id. Most severe first, then in
 * reported order.
 */
export function findingRows(
  events: readonly FindingSummary[],
  stored: readonly FindingInfo[] | undefined,
): FindingRow[] {
  const byId = new Map(events.map((finding) => [finding.id, finding]));
  const rows: FindingRow[] =
    stored !== undefined && stored.length > 0
      ? stored.map((finding) => ({
          id: finding.id,
          severity: finding.severity,
          title: finding.title,
          source: finding.source,
          target: finding.target ?? finding.pageUrl,
          resultId: finding.resultId,
          location: byId.get(finding.id)?.location,
          patchStatus: finding.patchStatus,
        }))
      : events.map((finding) => ({
          id: finding.id,
          severity: finding.severity,
          title: finding.title,
          source: finding.source,
          target: finding.target,
          resultId: finding.resultId ?? null,
          location: finding.location,
          patchStatus: finding.patchStatus,
        }));
  return rows
    .map((row, index) => ({ row, index }))
    .sort(
      (a, b) => SEVERITY_RANK[a.row.severity] - SEVERITY_RANK[b.row.severity] || a.index - b.index,
    )
    .map(({ row }) => row);
}

/** "2 catalog · 3 llm · 1 runner". */
function sourceCounts(rows: readonly FindingRow[]): string {
  const counts = new Map<FindingSource, number>();
  for (const row of rows) {
    if (row.source !== undefined) {
      counts.set(row.source, (counts.get(row.source) ?? 0) + 1);
    }
  }
  return [...counts]
    .map(([source, count]) => `${String(count)} ${SOURCE_LABEL[source]}`)
    .join(' · ');
}

/** Findings with their source (catalog / llm / runner …), location and patch state. */
export function FindingList({
  rows,
  onOpen,
  onOpenFinding,
  className,
}: {
  rows: readonly FindingRow[];
  onOpen: (resultId: string) => void;
  /** Opens a finding owned by a page (a visual change), which has no result. */
  onOpenFinding?: (findingId: string) => void;
  className?: string;
}) {
  const titleId = useId();
  return (
    <Panel
      title={
        <>
          Findings
          <span className="text-small font-normal text-text-3 tabular-nums">
            {String(rows.length)}
          </span>
        </>
      }
      titleId={titleId}
      className={className}
      right={<span className="text-small text-text-3">{sourceCounts(rows)}</span>}
    >
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-small text-text-3">No findings yet.</p>
      ) : (
        <ul data-testid="finding-list">
          {rows.map((row) => {
            const pageOwned = row.resultId === null && row.source === 'visual';
            const opens = row.resultId !== null || (pageOwned && onOpenFinding !== undefined);
            return (
              <li
                key={row.id}
                className={`relative grid grid-cols-[92px_minmax(0,1fr)_auto] items-center gap-x-4 border-b border-line px-4 py-2.5 last:border-b-0 ${opens ? 'row-action' : ''}`}
                data-source={row.source}
              >
                <SeverityLabel severity={row.severity} />
                <div className="min-w-0">
                  {opens ? (
                    <button
                      type="button"
                      onClick={() => {
                        if (row.resultId !== null) {
                          onOpen(row.resultId);
                        } else {
                          onOpenFinding?.(row.id);
                        }
                      }}
                      data-testid={pageOwned ? 'open-page-finding' : undefined}
                      className="block max-w-full truncate text-left text-text after:absolute after:inset-0 after:content-['']"
                    >
                      {row.title}
                    </button>
                  ) : (
                    <p className="truncate text-text">{row.title}</p>
                  )}
                  <p className="mt-0.5 flex min-w-0 items-center gap-1.5 truncate font-mono text-[11px] leading-4 text-text-3">
                    {!LOCATED.has(row.source) ? (
                      <span className="truncate">{row.target ?? ''}</span>
                    ) : row.location !== undefined && row.location !== 'unknown' ? (
                      <>
                        <CodeIcon aria-hidden className="size-3 shrink-0" />
                        <span className="truncate text-text-2">{row.location}</span>
                      </>
                    ) : row.location === 'unknown' ? (
                      <span>location unknown</span>
                    ) : (
                      <span className="truncate">{row.target ?? ''}</span>
                    )}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {row.patchStatus === undefined || row.patchStatus === 'none' ? null : (
                    <PatchStatusBadge status={row.patchStatus} compact />
                  )}
                  {row.source === undefined ? null : <SourceBadge source={row.source} />}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
