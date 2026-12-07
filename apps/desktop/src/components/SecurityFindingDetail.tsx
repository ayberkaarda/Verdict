import { type ReactNode, useEffect, useState } from 'react';
import {
  type CodeExcerpt,
  type HeaderRow,
  SOURCE_TAG,
  type SecurityRow,
  VERIFY_THRESHOLD,
  fixed2,
  impactText,
  verifierObservation,
} from '../ui/security';
import { ORIGIN_STATUS, type ProbeFindingFacts } from '../ui/probes';
import { SEVERITY_TEXT } from '../ui/status-style';
import { HttpExchangeViewer } from './HttpExchangeViewer';
import { CheckIcon, CodeIcon, CopyIcon, GlobeIcon, LockIcon, PackageIcon, UserIcon } from './icons';
import { SectionLabel } from './primitives';
import { SourceBadge } from './ProbeChips';
import { TemplatedPath } from './SecurityFindingList';
import { MonoTag, SeverityChip, VerificationChip } from './VerificationChip';

const FLAG_ROW: Readonly<Record<SecurityRow['severity'], string>> = {
  critical: 'bg-failed/10 shadow-[inset_2px_0_0_var(--color-failed)]',
  high: 'bg-failed/10 shadow-[inset_2px_0_0_var(--color-failed)]',
  medium: 'bg-flaky/10 shadow-[inset_2px_0_0_var(--color-flaky)]',
  low: 'bg-text-2/10 shadow-[inset_2px_0_0_var(--color-text-2)]',
};

const SEVERITY_WEIGHT_WORD: Readonly<Record<SecurityRow['severity'], string>> = {
  critical: 'critical weight',
  high: 'high weight',
  medium: 'medium weight',
  low: 'low weight',
};

function Section({ children, last = false }: { children: ReactNode; last?: boolean }) {
  return <div className={`px-[18px] py-3.5 ${last ? '' : 'border-b border-line'}`}>{children}</div>;
}

/** A 6 px meter with a tick at 0.80. */
function Meter({
  label,
  value,
  fill,
  empty,
}: {
  label: string;
  value: number | null;
  fill: string;
  /** Shown instead of the value (`not needed`, `not run`). */
  empty: string;
}) {
  return (
    <div className="min-w-0 flex-1">
      <div className="flex items-baseline justify-between gap-2 text-small">
        <span className="text-text-2">{label}</span>
        <span className={`font-mono tabular-nums ${value === null ? 'text-text-3' : 'text-text'}`}>
          {value === null ? empty : fixed2(value)}
        </span>
      </div>
      <div aria-hidden className="relative mt-1.5 h-1.5 rounded-full bg-bg-3">
        {value === null ? null : (
          <div
            className={`bar-fill bar-grow absolute inset-0 rounded-full ${fill}`}
            style={{ transform: `scaleX(${String(value)})` }}
          />
        )}
        <span
          className="absolute -top-0.5 h-2.5 w-px bg-text-2"
          style={{ left: `${String(VERIFY_THRESHOLD * 100)}%` }}
        />
      </div>
    </div>
  );
}

function Code({ excerpt, severity }: { excerpt: CodeExcerpt; severity: SecurityRow['severity'] }) {
  return (
    <div className="mt-2.5 overflow-x-auto rounded-card border border-line bg-bg-0 py-2">
      <pre className="min-w-max font-mono text-[12px] leading-5">
        {excerpt.lines.map((line, index) => {
          const number = excerpt.startLine + index;
          const flagged = number === excerpt.flaggedLine;
          return (
            <div
              key={number}
              className={`flex ${flagged ? FLAG_ROW[severity] : ''}`}
              aria-current={flagged ? 'true' : undefined}
            >
              <span
                className={`w-11 shrink-0 pr-3 text-right tabular-nums select-none ${flagged ? SEVERITY_TEXT[severity] : 'text-text-3'}`}
              >
                {String(number)}
              </span>
              <span className="pr-4 whitespace-pre text-text">{line === '' ? ' ' : line}</span>
            </div>
          );
        })}
      </pre>
    </div>
  );
}

function Headers({
  request,
  rows,
  severity,
}: {
  request: string;
  rows: readonly HeaderRow[];
  severity: SecurityRow['severity'];
}) {
  return (
    <div className="mt-2.5 overflow-hidden rounded-card border border-line bg-bg-0 font-mono text-[12px] leading-5">
      <p className="border-b border-line px-3 py-1.5 text-text-2">{request}</p>
      <ul>
        {rows.map((row) => (
          <li
            key={row.name}
            className={`flex items-center justify-between gap-3 px-3 py-1 ${row.flagged === true ? FLAG_ROW[severity] : ''}`}
          >
            <span className="truncate text-text">
              {row.name}
              {row.value === undefined ? null : <span className="text-text-3">: {row.value}</span>}
            </span>
            <span
              className={`shrink-0 ${
                row.state === 'present'
                  ? 'text-passed'
                  : row.state === 'missing'
                    ? row.flagged === true
                      ? SEVERITY_TEXT[severity]
                      : 'text-text-3'
                    : 'text-text-3'
              }`}
            >
              {row.state === 'not_checked' ? 'not checked on http' : row.state}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function CopyTarget({ text, kind }: { text: string; kind: SecurityRow['kind'] }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setCopied(false);
    }, 1400);
    return () => {
      clearTimeout(timer);
    };
  }, [copied]);
  const label = kind === 'url' ? 'Copy URL' : kind === 'package' ? 'Copy name' : 'Copy path';
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm shrink-0"
      onClick={() => {
        navigator.clipboard.writeText(text).then(
          () => {
            setCopied(true);
          },
          () => {
            // Clipboard access refused: the path stays on screen to select by hand.
          },
        );
      }}
    >
      <span className="grid size-4 place-items-center">
        {copied ? <CheckIcon className="text-passed" /> : <CopyIcon />}
      </span>
      <span aria-live="polite">{copied ? 'Copied' : label}</span>
    </button>
  );
}

function verificationMeta(row: SecurityRow, probe: ProbeFindingFacts | null): string {
  if (probe !== null) {
    return probe.noOwnership
      ? 'probe check, no ownership signal, no model call'
      : 'probe check, no model call';
  }
  switch (row.verification) {
    case 'deterministic':
      return 'rule match, no model call';
    case 'llm_confirmed':
    case 'llm_rejected':
      return 'checked by the analyzer model';
    case 'unverified':
      return 'no model call settled it';
  }
}

/** The recorded verifier observation, or a fixed sentence for states that need no model. */
function verdictText(row: SecurityRow, observation: string | null): string | null {
  if (observation !== null) {
    return observation;
  }
  switch (row.verification) {
    case 'deterministic':
      return 'The rule matches this exactly, so no model call was needed.';
    case 'unverified':
      return 'No model call settled this one (no model, no calls or no time left).';
    default:
      return null;
  }
}

/** The footer: what the scorer's breakdown says this finding did to the security score. */
function shareWords(
  row: SecurityRow,
  probe: ProbeFindingFacts | null,
): { amount: string; text: string; charged: boolean } {
  if (probe?.noOwnership === true && row.share.kind === 'not_counted') {
    return { amount: '±0.00', text: 'not scored: unverified, no ownership signal', charged: false };
  }
  switch (row.share.kind) {
    case 'charged':
      return {
        amount: impactText(row.share.penalty),
        text: `${SEVERITY_WEIGHT_WORD[row.severity]}, counted once for this rule and target`,
        charged: true,
      };
    case 'covered':
      return {
        amount: '±0.00',
        text: 'already counted once for this rule and target',
        charged: false,
      };
    case 'not_counted':
      return {
        amount: '±0.00',
        text:
          row.verification === 'llm_rejected'
            ? 'not counted: rejected by verification'
            : row.verification === 'unverified'
              ? 'not counted until verified'
              : 'not counted by the scorer',
        charged: false,
      };
    case 'unknown':
      return {
        amount: '—',
        text: 'this run’s score did not record which findings counted',
        charged: false,
      };
  }
}

/**
 * One security finding in full (DESIGN.md "SecurityFindingDetail"): what and where, how it was
 * verified against the 0.80 bar, the evidence (code or response headers, secrets masked), the
 * recommendation, and what it does to the security score.
 */
export function SecurityFindingDetail({
  row,
  runId,
  probe = null,
}: {
  row: SecurityRow;
  /** The run the finding belongs to; probe findings read their exchanges with it. */
  runId?: string | undefined;
  /** Probe findings: the probe and what the run recorded about it. */
  probe?: ProbeFindingFacts | null | undefined;
}) {
  const info = row.info;
  const excerpt = info?.excerpt;
  const headers = info?.responseHeaders;
  const secret = row.ruleId.startsWith('secrets.');
  const TargetIcon =
    row.kind === 'url' ? GlobeIcon : row.kind === 'package' ? PackageIcon : CodeIcon;
  const observation = verifierObservation(info);
  const verdict =
    probe === null
      ? verdictText(row, observation)
      : info?.hypothesis === undefined || info.hypothesis === ''
        ? null
        : info.hypothesis;
  const observations = (info?.observations ?? []).filter((entry) => entry.text !== observation);
  const modelChecked = row.verification === 'llm_confirmed' || row.verification === 'llm_rejected';
  const footer = shareWords(row, probe);
  return (
    <article aria-label={row.title} data-testid="security-detail">
      <Section>
        <div className="flex flex-wrap items-center gap-2">
          <SeverityChip severity={row.severity} />
          <MonoTag>{row.ruleId}</MonoTag>
          {row.source === 'probe' ? (
            <SourceBadge source="probe" />
          ) : (
            <MonoTag>{SOURCE_TAG[row.source]}</MonoTag>
          )}
        </div>
        <h3
          className={`mt-2.5 text-[16px] leading-[22px] font-semibold ${row.verification === 'llm_rejected' ? 'text-text-2' : 'text-text'}`}
        >
          {row.title}
        </h3>
        <div className="mt-1.5 flex items-center justify-between gap-3">
          <p className="flex min-w-0 items-center gap-2 font-mono text-[12px] leading-[18px] text-text">
            <TargetIcon aria-hidden className="size-3.5 shrink-0 text-text-3" />
            <span className="truncate">
              <TemplatedPath path={row.path} />
            </span>
            {row.position === '' ? null : <span className="-ml-2 shrink-0">{row.position}</span>}
          </p>
          <CopyTarget text={`${row.path}${row.position}`} kind={row.kind} />
        </div>
      </Section>

      <Section>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <VerificationChip verification={row.verification} confidence={row.confidence} />
          <span className="text-small text-text-3">{verificationMeta(row, probe)}</span>
        </div>
        <div className="mt-3.5 flex gap-4">
          <Meter
            label={
              probe !== null
                ? 'Probe confidence'
                : modelChecked
                  ? 'Confidence after verification'
                  : 'Scanner confidence'
            }
            value={row.confidence}
            fill={row.verification === 'llm_confirmed' ? 'bg-accent' : 'bg-[#5C6673]'}
            empty="not recorded"
          />
          {probe === null ? null : (
            <dl className="grid shrink-0 grid-cols-[auto_auto] gap-x-4 text-small">
              <dt className="text-text-2">Requests</dt>
              <dd className="text-right font-mono text-text tabular-nums">
                {probe.requests === null
                  ? `cap ${String(probe.probe.cap)}`
                  : `${String(probe.requests)} of ${String(probe.probe.cap)}`}
              </dd>
              <dt className="text-text-2">Origin</dt>
              <dd className="text-right text-text">
                {probe.origin === null ? 'not recorded' : ORIGIN_STATUS[probe.origin].label}
              </dd>
            </dl>
          )}
        </div>
        {verdict === null ? null : (
          <p className="mt-3 text-[13px] leading-5 text-text-2">{verdict}</p>
        )}
        {probe?.noOwnership === true ? (
          <p
            className="mt-3 flex gap-2 rounded-card bg-bg-2 px-3 py-2.5 text-small text-text-2"
            data-testid="idor-ownership-note"
          >
            <UserIcon aria-hidden className="mt-px size-3.5 shrink-0 text-text-3" />
            <span>
              Ownership signal: <span className="font-semibold text-text">none found</span>. With
              one (the test account named in its own order, or a different owner in the neighbour)
              this check is deterministic at 0.85 and scored.
            </span>
          </p>
        ) : null}
      </Section>

      {probe !== null && runId !== undefined ? (
        <Section>
          <HttpExchangeViewer runId={runId} row={row} />
        </Section>
      ) : (
        <Section>
          <div className="flex items-baseline justify-between">
            <SectionLabel>
              {excerpt !== undefined
                ? 'Code'
                : headers !== undefined
                  ? 'Response headers'
                  : 'Evidence'}
            </SectionLabel>
            {excerpt === undefined ? null : (
              <span className="text-small text-text-3 tabular-nums">
                lines {String(excerpt.startLine)}–
                {String(excerpt.startLine + excerpt.lines.length - 1)}
              </span>
            )}
          </div>
          {excerpt !== undefined ? (
            <Code excerpt={excerpt} severity={row.severity} />
          ) : headers !== undefined ? (
            <Headers request={headers.request} rows={headers.rows} severity={row.severity} />
          ) : observations.length === 0 ? (
            <p className="mt-2 text-small text-text-3">
              The stored finding names no occurrences beyond its target.
            </p>
          ) : (
            <ul className="mt-2 space-y-1 font-mono text-[12px] leading-[18px] text-text-2">
              {observations.map((observation, index) => (
                <li key={index} className="break-words">
                  {observation.text}
                </li>
              ))}
            </ul>
          )}
          {secret ? (
            <p className="mt-2.5 flex items-start gap-2 text-small text-text-3">
              <LockIcon aria-hidden className="mt-px size-3.5 shrink-0" />
              The value is masked here, in stored findings and in exports.
            </p>
          ) : null}
        </Section>
      )}

      <Section>
        <SectionLabel>Recommendation</SectionLabel>
        <p className="mt-2 text-[13px] leading-5 text-text">
          {info?.recommendation === undefined || info.recommendation === ''
            ? 'Review the flagged code and the rule’s description.'
            : info.recommendation}
        </p>
        {info?.fix === undefined ? null : (
          <pre className="mt-2.5 overflow-x-auto rounded-card border border-line bg-bg-0 px-3 py-2.5 font-mono text-[12px] leading-5 text-text">
            {info.fix}
          </pre>
        )}
      </Section>

      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-line bg-bg-0 px-[18px] py-3 text-small">
        <span className="text-text-3">Security score</span>
        <span
          className={`font-mono tabular-nums ${footer.charged ? SEVERITY_TEXT[row.severity] : 'text-text-2'}`}
        >
          {footer.amount}
        </span>
        <span className="text-text-2">{footer.text}</span>
      </div>
    </article>
  );
}
