import { useId, useState } from 'react';
import type { HealthScore, RunMode } from '../engine/run-events';
import { Presence } from '../motion/Presence';
import { scoreText } from '../ui/format';
import { type PenaltyLine, type SecurityState, fixed2, weightSegments } from '../ui/security';
import { BAND_FILL, scoreBand } from '../ui/status-style';
import { ChevronIcon, DashIcon, WarningIcon } from './icons';

/** The Security row of the Health panel: scored with its notes, scanning, or n/a with why. */
export function SecurityScoreRow({
  state,
  penalty,
  counted,
  unverified,
  rejected,
  auditNote,
}: {
  state: SecurityState;
  penalty: number;
  counted: number;
  unverified: number;
  rejected: number;
  /** `Dependency audit not run · no consent`, or null when it ran. */
  auditNote: string | null;
}) {
  const value = state.kind === 'scored' ? state.value : null;
  const band = scoreBand(value);
  return (
    <div className="py-2.5" data-testid="security-row" data-state={state.kind}>
      <div className="flex items-baseline justify-between">
        <span className="text-text">Security</span>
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
          <p className="mt-1.5 text-small text-text-2">
            Penalty {fixed2(penalty)} from {String(counted)} counted{' '}
            {counted === 1 ? 'finding' : 'findings'}
          </p>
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
      ) : state.warn ? (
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
    </div>
  );
}

const PENALTY_WORD: Readonly<Record<PenaltyLine['severity'], string>> = {
  critical: 'critical',
  high: 'high',
  medium: 'medium',
  low: 'low',
};

/** Four segments weighted by base weight, each filled to its sub-score; n/a is a dashed outline. */
export function WeightsBar({ mode, score }: { mode: RunMode; score: HealthScore | null }) {
  const segments = weightSegments(mode, score);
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
  lines,
  penalty,
}: {
  mode: RunMode;
  score: HealthScore | null;
  security: SecurityState;
  lines: readonly PenaltyLine[];
  penalty: number;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const scored = security.kind === 'scored';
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
          {scored ? (
            <div className="rounded-card bg-bg-2 px-3 py-3">
              <p className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
                Security penalty
              </p>
              <table className="mt-2 w-full text-small tabular-nums">
                <tbody>
                  {lines.map((line) => (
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
                Each rule and target counts once. Unverified and rejected findings, and a skipped
                dependency audit, add nothing. The penalty is capped at 1.
              </p>
            </div>
          ) : (
            <p className="text-small text-text-2">{naSentence(mode, security)}</p>
          )}
          <WeightsBar mode={mode} score={score} />
        </div>
      </Presence>
    </div>
  );
}

function naSentence(mode: RunMode, security: SecurityState): string {
  if (mode === 'quick') {
    return 'Quick mode has no scanner, so security is n/a and adds nothing. Quick scores with three weights: functional 0.50, stability 0.30 and accessibility 0.20.';
  }
  if (security.kind === 'scanning') {
    return 'Until the scan completes, overall uses the other three sub-scores. Their weights are divided by their sum, 0.80.';
  }
  return 'A partial scan could miss findings, so it is not scored. Security is n/a and overall uses the other three, divided by 0.80. The next complete scan scores again.';
}
