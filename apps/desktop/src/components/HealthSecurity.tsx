import { useId, useState } from 'react';
import type { HealthScore, RunMode } from '../engine/run-events';
import { Presence } from '../motion/Presence';
import { scoreText } from '../ui/format';
import {
  type PenaltyLine,
  type SecurityState,
  fixed2,
  keptWeight,
  partialText,
  penaltyLines,
  weightSegments,
} from '../ui/security';
import type { ProbeHealthNote } from '../ui/probes';
import { BAND_FILL, scoreBand } from '../ui/status-style';
import { CheckIcon, ChevronIcon, DashIcon, WarningIcon } from './icons';

/** The Security row of the Health panel: scored with its notes, scanning, or n/a with why. */
export function SecurityScoreRow({
  state,
  penalty,
  counted,
  notCounted,
  partial,
  auditNote,
  markedPartial = partial !== null,
  probesIncomplete = false,
  probeNote = null,
  probeCounted = null,
}: {
  state: SecurityState;
  /** The scorer's penalty, or the stored sub-score's complement when no breakdown was recorded. */
  penalty: number | null;
  /** Counted rule-and-target pairs from the scorer's breakdown; null when not recorded. */
  counted: number | null;
  /** The scanner's recorded verification counts; null when not recorded. */
  notCounted: { unverified: number; rejected: number } | null;
  /** Unverified high or critical findings that mark the sub-score partial; null when it is not. */
  partial: number | null;
  /** `Dependency audit not run · no consent`, or null when it ran. */
  auditNote: string | null;
  /** The scorer marked the sub-score partial (unverified high findings or unfinished probes). */
  markedPartial?: boolean | undefined;
  /** The scorer recorded that PROBING started but did not finish. */
  probesIncomplete?: boolean | undefined;
  /** Deep runs: the probe line (probing, completed, not run, incomplete). */
  probeNote?: ProbeHealthNote | null | undefined;
  /** Counted rule-and-target pairs that came from probes; null when not recorded. */
  probeCounted?: number | null | undefined;
}) {
  const value = state.kind === 'scored' ? state.value : null;
  const band = scoreBand(value);
  const penaltyLine = (kept: boolean) =>
    penalty === null ? null : (
      <p className="mt-1.5 text-small text-text-2">
        Penalty {fixed2(penalty)}
        {counted === null
          ? ''
          : ` from ${String(counted)} counted ${counted === 1 ? 'finding' : 'findings'}`}
        {counted !== null && probeCounted !== null && probeCounted > 0 && !kept
          ? `, ${String(probeCounted)} of them from probes`
          : ''}
        {kept ? ', kept from the probes that ran' : ''}
      </p>
    );
  const unverified = notCounted?.unverified ?? 0;
  const rejected = notCounted?.rejected ?? 0;
  return (
    <div className="py-2.5" data-testid="security-row" data-state={state.kind}>
      <div className="flex items-baseline justify-between">
        <span className="flex items-center gap-2 text-text">
          Security
          {value !== null && markedPartial ? (
            <span
              className="inline-flex h-[18px] items-center gap-1 rounded-chip bg-warn/14 px-1.5 text-[11px] font-semibold text-warn"
              data-testid="security-partial"
            >
              <WarningIcon aria-hidden className="size-3" strokeWidth={2.2} />
              Partial
            </span>
          ) : null}
        </span>
        <span
          className={`tabular-nums ${value === null ? 'text-text-3' : 'font-semibold text-text'}`}
        >
          {state.kind === 'scanning' ? 'scanning' : scoreText(value)}
        </span>
      </div>
      {state.kind === 'scored' ? (
        <>
          <div aria-hidden className="mt-2 h-1 overflow-hidden rounded-full bg-bg-3">
            <div
              className={`bar-fill bar-grow h-full rounded-full ${BAND_FILL[band]}`}
              style={{ transform: `scaleX(${String(state.value)})` }}
            />
          </div>
          {probesIncomplete && probeNote?.kind === 'incomplete' ? (
            <div className="mt-1.5" data-testid="probes-partial">
              <p className="flex items-start gap-1.5 text-small text-text">
                <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warn" />
                Partial: probes did not finish
                {probeNote.reason === null ? '' : ` (${probeNote.reason})`}
              </p>
              {probeNote.unfinished === '' ? null : (
                <p className="mt-0.5 text-small text-text-2">{probeNote.unfinished}</p>
              )}
            </div>
          ) : probesIncomplete ? (
            <p
              className="mt-1.5 flex items-start gap-1.5 text-small text-text"
              data-testid="probes-partial"
            >
              <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warn" />
              Partial: probes did not finish
            </p>
          ) : null}
          {penalty === null || probesIncomplete ? null : penaltyLine(false)}
          {partial === null ? null : (
            <p className="mt-0.5 flex items-start gap-1.5 text-small text-text-2">
              <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warn" />
              {partialText(partial)}
            </p>
          )}
          {penalty !== null && probesIncomplete ? penaltyLine(true) : null}
          {unverified + rejected === 0 ? null : (
            <p className="mt-0.5 text-small text-text-3">
              Not counted:{' '}
              {[
                unverified === 0 ? null : `${String(unverified)} unverified`,
                rejected === 0 ? null : `${String(rejected)} rejected`,
              ]
                .filter((part) => part !== null)
                .join(', ')}
            </p>
          )}
          {auditNote === null ? null : (
            <p className="mt-0.5 flex items-center gap-1.5 text-small text-text-3">
              <DashIcon aria-hidden className="size-3.5 shrink-0" />
              {auditNote}
            </p>
          )}
          <ProbeLine note={probeNote} />
        </>
      ) : state.kind === 'scanning' ? (
        <>
          <div aria-hidden className="mt-2 h-1 overflow-hidden rounded-full bg-bg-3">
            {state.progress === null ? null : (
              <div
                className="phase-fill h-full rounded-full bg-accent/55"
                style={{ transform: `scaleX(${String(state.progress)})` }}
              />
            )}
          </div>
          <p className="mt-1.5 flex items-center gap-2 text-small text-text-2">
            <span
              aria-hidden
              className="size-1.5 shrink-0 animate-pulse-soft rounded-full bg-accent"
            />
            {state.note}
          </p>
          <p className="mt-0.5 text-small text-text-3">Joins the score when the scan completes</p>
        </>
      ) : null}
      {state.kind === 'scored' || state.kind === 'scanning' ? null : state.warn ? (
        <>
          <p className="mt-1.5 flex items-start gap-1.5 text-small text-text-2">
            <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warn" />
            {state.reason}
          </p>
          {state.detail === undefined ? null : (
            <p className="mt-0.5 text-small text-text-3">{state.detail}</p>
          )}
        </>
      ) : (
        <p className="mt-1.5 text-small text-text-3">{state.reason}</p>
      )}
      {state.kind !== 'scored' && probeNote !== null ? <ProbeLine note={probeNote} /> : null}
    </div>
  );
}

/** The probe status line under the Security row of a Deep run (DESIGN.md "Health panel with probes"). */
function ProbeLine({ note }: { note: ProbeHealthNote | null }) {
  if (note === null) {
    return null;
  }
  switch (note.kind) {
    case 'probing':
      return (
        <div data-testid="probe-health" data-kind="probing">
          <p className="mt-1.5 flex items-center gap-2 text-small text-text-2">
            <span
              aria-hidden
              className="size-1.5 shrink-0 animate-pulse-soft rounded-full bg-accent"
            />
            Probing · {String(note.findings)} probe {note.findings === 1 ? 'finding' : 'findings'}{' '}
            so far
          </p>
          <p className="mt-0.5 text-small text-text-3">
            Probe findings join the score as they are found
          </p>
        </div>
      );
    case 'completed':
      return (
        <p
          className="mt-0.5 flex items-center gap-1.5 text-small text-text-3"
          data-testid="probe-health"
          data-kind="completed"
        >
          <CheckIcon aria-hidden className="size-3.5 shrink-0" />
          Probes completed · {String(note.requests)} of 150 requests
        </p>
      );
    case 'not_run':
      return (
        <p
          className="mt-0.5 flex items-center gap-1.5 text-small text-text-3"
          data-testid="probe-health"
          data-kind="not_run"
        >
          <DashIcon aria-hidden className="size-3.5 shrink-0" />
          Probes not run · {note.reason}
        </p>
      );
    case 'incomplete':
      // Shown with the partial note above.
      return null;
  }
}

const PENALTY_WORD: Readonly<Record<PenaltyLine['severity'], string>> = {
  critical: 'critical',
  high: 'high',
  medium: 'medium',
  low: 'low',
};

/**
 * The scorer's weights, each segment as wide as its base weight and filled to its sub-score; a
 * sub-score that took no part is a dashed outline. Shown only when the score records its weights.
 */
export function WeightsBar({ score }: { score: HealthScore | null }) {
  const segments = weightSegments(score);
  if (segments === null) {
    return null;
  }
  return (
    <div className="mt-4" data-testid="weights-bar">
      <div className="flex items-baseline justify-between">
        <p className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
          Weights in overall
        </p>
        <p className="font-mono text-mono text-text-3">
          overall{' '}
          {score?.overall === null || score?.overall === undefined ? 'n/a' : fixed2(score.overall)}
        </p>
      </div>
      <ul className="mt-2 flex gap-1.5">
        {segments.map((segment) => {
          const band = scoreBand(segment.value);
          const na = segment.effective === null;
          return (
            <li
              key={segment.key}
              className="min-w-0"
              style={{ flexGrow: segment.base, flexBasis: 0 }}
              aria-label={`${segment.label}: ${na ? 'n/a' : `weight ${fixed2(segment.effective ?? 0)}, score ${scoreText(segment.value)}`}`}
            >
              {na ? (
                <div
                  aria-hidden
                  className="h-2.5 rounded-chip border border-dashed border-line-2"
                />
              ) : (
                <div aria-hidden className="h-2.5 overflow-hidden rounded-chip bg-bg-3">
                  <div
                    className={`bar-fill bar-grow h-full ${BAND_FILL[band]}`}
                    style={{ transform: `scaleX(${String(segment.value ?? 0)})` }}
                  />
                </div>
              )}
              <p aria-hidden className="mt-1.5 truncate text-small text-text-2">
                {segment.label}
              </p>
              <p aria-hidden className="font-mono text-mono text-text-3 tabular-nums">
                {na ? 'n/a' : fixed2(segment.effective ?? 0)}
              </p>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * "How this score is built": the security penalty table when security is scored, otherwise
 * why it is n/a, then the weights behind the overall score. Revealed with the Presence enter.
 */
export function ScoreBreakdown({
  mode,
  score,
  security,
  probeNote = null,
}: {
  mode: RunMode;
  score: HealthScore | null;
  security: SecurityState;
  /** Deep runs: what the probes did, for the explanation under the penalty table. */
  probeNote?: ProbeHealthNote | null | undefined;
}) {
  const table = penaltyLines(score);
  const penalty = table?.penalty ?? null;
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const scored = security.kind === 'scored';
  const recorded = score?.breakdown !== undefined;
  return (
    <div className="border-t border-line pt-3">
      <button
        type="button"
        className="btn btn-ghost btn-sm -ml-2.5"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          setOpen((value) => !value);
        }}
        data-testid="score-breakdown-toggle"
      >
        <ChevronIcon aria-hidden className="disclosure-chevron size-3.5" data-open={open} />
        How this score is built
      </button>
      <Presence show={open}>
        <div id={bodyId} className="pt-2 pb-1">
          {scored && table !== null && penalty !== null ? (
            <div className="rounded-card bg-bg-2 px-3 py-3">
              <p className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
                Security penalty
              </p>
              <table className="mt-2 w-full text-small tabular-nums">
                <tbody>
                  {table.lines.map((line) => (
                    <tr key={line.severity}>
                      <td className="py-0.5 text-text-2">
                        {String(line.count)} {PENALTY_WORD[line.severity]}
                      </td>
                      <td className="py-0.5 text-right font-mono text-text-3">
                        × {fixed2(line.weight)}
                      </td>
                      <td className="w-12 py-0.5 text-right font-mono text-text">
                        {fixed2(line.total)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 flex items-baseline justify-between gap-2 border-t border-line pt-2 text-small">
                <span className="text-text-2">Security = 1 − penalty</span>
                <span className="font-mono text-text tabular-nums">
                  1 − {fixed2(penalty)} = {fixed2(1 - penalty)}
                </span>
              </p>
              <p className="mt-2 text-small text-text-3">
                {mode === 'deep'
                  ? 'Each rule and target counts once, probe findings included. Unverified and rejected findings, a skipped audit and probes that did not run add nothing. The penalty is capped at 1.'
                  : 'Each rule and target counts once. Unverified and rejected findings, and a skipped dependency audit, add nothing. The penalty is capped at 1.'}
              </p>
            </div>
          ) : scored ? (
            <p className="text-small text-text-2">
              This run’s score was stored without its breakdown, so only the sub-score is shown:
              security {fixed2(score?.security ?? 0)}, penalty {fixed2(1 - (score?.security ?? 0))}.
            </p>
          ) : (
            <p className="text-small text-text-2">{naSentence(mode, security, score)}</p>
          )}
          {scored ? <PartialExplanation score={score} probeNote={probeNote} /> : null}
          {recorded ? null : (
            <p className="mt-2 text-small text-text-3">
              The weights used were not recorded with this score.
            </p>
          )}
          <WeightsBar score={score} />
        </div>
      </Presence>
    </div>
  );
}

/** Why security is partial (or why probes changed nothing), from the recorded breakdown. */
function PartialExplanation({
  score,
  probeNote,
}: {
  score: HealthScore | null;
  probeNote: ProbeHealthNote | null;
}) {
  const security = score?.breakdown?.security;
  const sentences: string[] = [];
  if (security?.partial === true && security.probesIncomplete === true) {
    sentences.push(
      probeNote?.kind === 'incomplete' && probeNote.reason === 'deadline'
        ? 'Probes stopped at the run deadline, so security is marked partial: the probes that did not finish could have found more. The findings they did report count like scanner findings. The next Deep run that finishes its probes scores in full.'
        : 'Probes did not finish, so security is marked partial: the probes that did not finish could have found more. The findings they did report count like scanner findings. The next Deep run that finishes its probes scores in full.',
    );
  }
  if (security?.partial === true && security.unverifiedHigh > 0) {
    sentences.push(
      `Security is partial because ${String(security.unverifiedHigh)} high or critical ${security.unverifiedHigh === 1 ? 'finding stayed' : 'findings stayed'} unverified: shown, not scored.`,
    );
  }
  if (probeNote?.kind === 'not_run' && probeNote.reason === 'not authorised') {
    sentences.push(
      'No origin was authorised for probing, so no probe ran. A probe that did not run never lowers the score or marks it partial.',
    );
  }
  if (sentences.length === 0) {
    return null;
  }
  return (
    <div className="mt-3 space-y-2 text-small text-text-2" data-testid="partial-explanation">
      {sentences.map((sentence) => (
        <p key={sentence}>{sentence}</p>
      ))}
    </div>
  );
}

function naSentence(mode: RunMode, security: SecurityState, score: HealthScore | null): string {
  const kept = keptWeight(score);
  const divided = kept === null ? '' : ` Their weights are divided by their sum, ${fixed2(kept)}.`;
  if (mode === 'quick') {
    return `Quick mode has no scanner, so security is n/a and adds nothing.${divided}`;
  }
  if (security.kind === 'scanning') {
    return `Until the scan completes, overall uses the other sub-scores.${divided}`;
  }
  return `A partial scan could miss findings, so it is not scored. Security is n/a and overall uses the other sub-scores.${divided} The next complete scan scores again.`;
}
