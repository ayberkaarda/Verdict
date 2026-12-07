import { useId, useMemo } from 'react';
import type { FindingSummary, HealthScore, Severity } from '../engine/run-events';
import type { RunState } from '../engine/run-state';
import { ViewTransition } from '../motion/ViewTransition';
import { clock, scoreText } from '../ui/format';
import { modeInfo } from '../ui/modes';
import { probeHealthNote } from '../ui/probes';
import {
  auditHealthNote,
  isSecurityFinding,
  partialSecurity,
  penaltyLines,
  probesIncomplete,
  securityMarkedPartial,
  securityPenalty,
  securityState,
} from '../ui/security';
import {
  BAND_FILL,
  SEVERITY_LABEL,
  SEVERITY_ORDER,
  SEVERITY_TEXT,
  scoreBand,
} from '../ui/status-style';
import { ScoreBreakdown, SecurityScoreRow } from './HealthSecurity';
import { CrossIcon, WarningIcon } from './icons';
import { Panel, SectionLabel } from './primitives';
import { ScoreRing } from './ScoreRing';

function SubScore({
  label,
  value,
  note,
  noteTone = 'neutral',
}: {
  label: string;
  value: number | null;
  note?: string | undefined;
  noteTone?: 'neutral' | 'warn';
}) {
  const band = scoreBand(value);
  return (
    <div className="border-b border-line py-2.5">
      <div className="flex items-baseline justify-between">
        <span className="text-text">{label}</span>
        <span
          className={`tabular-nums ${value === null ? 'text-text-3' : 'font-semibold text-text'}`}
        >
          {scoreText(value)}
        </span>
      </div>
      {value === null ? null : (
        <div aria-hidden className="mt-2 h-1 overflow-hidden rounded-full bg-bg-3">
          <div
            className={`bar-fill bar-grow h-full rounded-full ${BAND_FILL[band]}`}
            style={{ transform: `scaleX(${String(value)})` }}
          />
        </div>
      )}
      {note === undefined ? null : (
        <p
          className={`mt-1.5 flex items-center gap-1.5 text-small ${noteTone === 'warn' ? 'text-text-2' : 'text-text-3'}`}
        >
          {noteTone === 'warn' ? <WarningIcon className="size-3.5 shrink-0 text-warn" /> : null}
          {note}
        </p>
      )}
    </div>
  );
}

function countBySeverity(
  findings: readonly { id: string; severity: Severity }[],
): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  const seen = new Set<string>();
  for (const finding of findings) {
    if (!seen.has(finding.id)) {
      seen.add(finding.id);
      counts[finding.severity] += 1;
    }
  }
  return counts;
}

/** Score ring, sub-scores with their n/a states, finding counters and the latest finding. */
export function HealthPanel({
  run,
  now,
  stored,
  className,
}: {
  run: RunState;
  /** Wall-clock now, for the scan's progress while it runs. */
  now?: number | undefined;
  /**
   * The run's stored findings: undefined while they load (or when they could not be read). A
   * stored run reopened after a restart has no live findings, so its counts wait for these.
   */
  stored?:
    | readonly {
        id: string;
        severity: Severity;
        category?: string | undefined;
        source?: string | undefined;
        verification?: string | null | undefined;
      }[]
    | undefined;
  className?: string;
}) {
  const titleId = useId();
  const merged = useMemo(() => [...run.findings, ...(stored ?? [])], [run.findings, stored]);
  // The number of security findings is known live (events) or once the stored list arrived.
  const known = run.status === 'running' || stored !== undefined;
  const securityFindings = known
    ? new Set(merged.filter(isSecurityFinding).map((finding) => finding.id)).size
    : null;
  const security = securityState(run, now ?? run.startedAt + run.lastEventMs, securityFindings);
  const score: HealthScore | null = run.score;
  const table = penaltyLines(score);
  const verification = run.summary?.scanner?.verification;
  const live = run.status === 'running';
  const counts = countBySeverity(merged);
  const latest = run.findings.at(-1);
  // The scorer explains a p0 cap in its notes; that note belongs under Functional.
  const notes = score?.notes ?? [];
  const capNote = notes.find((note) => note.toLowerCase().includes('p0'));
  const otherNotes = notes.filter((note) => note !== capNote);
  const caption = live ? 'provisional' : run.partial ? 'partial' : 'final';
  const probeFindings = new Set(
    merged.filter((finding) => finding.source === 'probe').map((finding) => finding.id),
  ).size;
  const probeNote = probeHealthNote(run, probeFindings);
  // Probe findings stay unverified only for ID manipulation without an ownership signal; the
  // scanner's own count does not include them.
  const probeUnverified = new Set(
    merged
      .filter((finding) => finding.source === 'probe' && finding.verification === 'unverified')
      .map((finding) => finding.id),
  ).size;
  const probeCounted =
    score?.breakdown?.security === undefined
      ? null
      : score.breakdown.security.counted.filter((entry) => entry.ruleId.startsWith('probe.'))
          .length;
  const stoppedWhileProbing =
    run.partial && probeNote?.kind === 'incomplete' && probeNote.reason === 'deadline';

  return (
    <Panel title="Health" titleId={titleId} className={className} bodyClassName="overflow-y-auto">
      <div className="px-5 pt-5 pb-5">
        <div className="flex flex-col items-center">
          <ScoreRing score={score?.overall ?? null} size={120} caption={caption} />
          <p className="mt-3 text-center text-small text-text-3">
            {score === null
              ? 'Appears after three finished tests'
              : live
                ? run.mode === 'deep'
                  ? 'Updates after every finished test and probe'
                  : 'Updates after every finished test'
                : stoppedWhileProbing
                  ? `The run reached its ${clock(modeInfo(run.mode).totalMs)} budget while probing`
                  : run.partial
                    ? 'From what the run gathered before it ended'
                    : 'Final score of this run'}
          </p>
        </div>

        <div className="mt-4">
          <SubScore
            label="Functional"
            value={score?.functional ?? null}
            note={
              capNote ??
              ((score?.functional ?? null) === null ? 'Needs three executed tests' : undefined)
            }
            noteTone={capNote === undefined ? 'neutral' : 'warn'}
          />
          <SubScore
            label="Stability"
            value={score?.stability ?? null}
            note={(score?.stability ?? null) === null ? 'No pages or tests yet' : undefined}
          />
          <SubScore
            label="Accessibility"
            value={score?.a11y ?? null}
            note={(score?.a11y ?? null) === null ? 'No accessibility scan finished' : undefined}
          />
          <SecurityScoreRow
            state={security}
            penalty={securityPenalty(score)}
            counted={table?.pairs ?? null}
            notCounted={
              verification === undefined
                ? null
                : {
                    unverified: verification.unverified + probeUnverified,
                    rejected: verification.rejected,
                  }
            }
            partial={partialSecurity(score)}
            auditNote={auditHealthNote(run.summary?.scanner)}
            markedPartial={securityMarkedPartial(score)}
            probesIncomplete={probesIncomplete(score)}
            probeNote={probeNote}
            probeCounted={probeCounted}
          />
          {otherNotes.map((note) => (
            <p key={note} className="mt-1 flex items-start gap-1.5 text-small text-text-2">
              <WarningIcon className="mt-px size-3.5 shrink-0 text-warn" />
              {note}
            </p>
          ))}
        </div>

        <div className="mt-3">
          <ScoreBreakdown mode={run.mode} score={score} security={security} probeNote={probeNote} />
        </div>

        <div className="mt-4 border-t border-line pt-5">
          <SectionLabel>Findings</SectionLabel>
          <dl className="mt-3 grid grid-cols-2 gap-2">
            {SEVERITY_ORDER.map((severity) => (
              <div
                key={severity}
                className="flex flex-col-reverse rounded-card bg-bg-2 px-3 py-2.5"
              >
                <dt className="text-small text-text-2">{SEVERITY_LABEL[severity]}</dt>
                <dd
                  className={`text-[22px] leading-7 font-semibold tabular-nums ${
                    known && counts[severity] > 0 ? SEVERITY_TEXT[severity] : 'text-text-3'
                  }`}
                >
                  {known || counts[severity] > 0 ? String(counts[severity]) : '–'}
                </dd>
              </div>
            ))}
          </dl>
          {latest === undefined ? null : (
            <ViewTransition viewKey={latest.id} className="mt-3">
              <LatestFinding finding={latest} />
            </ViewTransition>
          )}
        </div>
      </div>
    </Panel>
  );
}

function LatestFinding({ finding }: { finding: FindingSummary }) {
  const tone = SEVERITY_TEXT[finding.severity];
  const Glyph =
    finding.severity === 'critical' || finding.severity === 'high' ? CrossIcon : WarningIcon;
  return (
    <div className="rounded-card border border-line-2 p-3.5">
      <p
        className={`flex items-center gap-2 text-label font-semibold tracking-[0.06em] uppercase ${tone}`}
      >
        <Glyph aria-hidden className="size-3.5" strokeWidth={2.2} />
        {SEVERITY_LABEL[finding.severity]} · Latest
      </p>
      <p className="mt-1.5 pl-5.5 text-text">{finding.title}</p>
      {finding.target === null ? null : (
        <p className="mt-0.5 truncate pl-5.5 font-mono text-mono text-text-3">{finding.target}</p>
      )}
    </div>
  );
}
