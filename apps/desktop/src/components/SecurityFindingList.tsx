import { useId } from 'react';
import type { Severity } from '../engine/history-types';
import {
  type FindingsLoad,
  type ScoreShare,
  type SecurityCounts,
  type SecurityRow,
  type SeverityFilter,
  type SourceFilter,
  type StateFilter,
  VERIFY_CONTEXT_LINES,
  VERIFY_THRESHOLD,
  fixed2,
  impactText,
} from '../ui/security';
import { SEVERITY_LABEL, SEVERITY_ORDER } from '../ui/status-style';
import { SeverityLabel } from './FindingBadges';
import { CodeIcon, CrosshairIcon, GlobeIcon, InfoIcon, PackageIcon, SearchIcon } from './icons';
import { Panel } from './primitives';
import { SourceBadge } from './ProbeChips';
import { VerificationChip } from './VerificationChip';

/** The Score column: the scorer's charge, or a dash with why not. */
export function shareCell(share: ScoreShare): { text: string; label: string; charged: boolean } {
  switch (share.kind) {
    case 'charged':
      return {
        text: impactText(share.penalty),
        label: `lowers security by ${fixed2(share.penalty)}`,
        charged: true,
      };
    case 'covered':
      return {
        text: '±0.00',
        label: 'counted once, on another finding with this rule and target',
        charged: false,
      };
    case 'not_counted':
      return { text: '—', label: 'not counted', charged: false };
    case 'unknown':
      return { text: '—', label: 'not recorded for this run', charged: false };
  }
}

const COLUMNS = 'grid grid-cols-[92px_minmax(0,1fr)_48px_128px_52px] items-center gap-x-3.5';

function Chip({
  pressed,
  onClick,
  label,
  count,
  icon,
}: {
  pressed: boolean;
  onClick: () => void;
  label: string;
  count?: number | undefined;
  icon?: typeof CodeIcon | undefined;
}) {
  const Icon = icon;
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={`filter-chip inline-flex h-7 items-center gap-1.5 rounded-control border px-2.5 text-[13px] ${
        pressed ? 'border-line-2 bg-bg-3 font-semibold text-text' : 'border-transparent text-text-2'
      }`}
    >
      {Icon === undefined ? null : <Icon aria-hidden className="size-3.5 shrink-0" />}
      {label}
      {count === undefined ? null : (
        <span className="text-text-3 tabular-nums">{String(count)}</span>
      )}
    </button>
  );
}

/** A path with `{id}` templates shown in accent (IDOR targets keep the template). */
export function TemplatedPath({ path }: { path: string }) {
  const parts = path.split(/(\{[^{}/]+\})/);
  return (
    <>
      {parts.map((part, index) =>
        /^\{[^{}/]+\}$/.test(part) ? (
          <span key={index} className="text-accent">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

/**
 * `[source] rule  <icon> path:48:7`: the source badge (Phase 6), the rule, then the target. The
 * path may shorten, the position never does.
 */
export function TargetLine({ row, badge = false }: { row: SecurityRow; badge?: boolean }) {
  const Icon = row.kind === 'url' ? GlobeIcon : row.kind === 'package' ? PackageIcon : CodeIcon;
  return (
    <span className="flex min-w-0 items-center gap-2 font-mono text-[11px] leading-4 text-text-3">
      {badge ? <SourceBadge source={row.source} /> : null}
      <span className="shrink-0 text-text-2">{row.ruleId}</span>
      {badge ? null : <Icon aria-hidden className="size-3 shrink-0" />}
      <span className="flex min-w-0">
        <span className="truncate">
          <TemplatedPath path={row.path} />
        </span>
        {row.position === '' ? null : <span className="shrink-0">{row.position}</span>}
      </span>
    </span>
  );
}

/**
 * The run's security findings (DESIGN.md "SecurityFindingList"): severity and verification
 * filters, a search over rule, file and URL, and one selectable row per finding with its
 * confidence, verification state and what it takes off the score.
 */
export function SecurityFindingList({
  rows,
  total,
  load = { status: 'ready' },
  counts,
  scope,
  severity,
  state,
  query,
  selectedId,
  onSeverity,
  onState,
  onQuery,
  onSelect,
  source = 'all',
  onSource,
  probes = false,
}: {
  /** Rows after filtering. */
  rows: readonly SecurityRow[];
  total: number;
  /** Whether the stored findings are complete, still loading, or could not be read. */
  load?: FindingsLoad | undefined;
  counts: SecurityCounts;
  /** Right of the title: `SAST · dependency audit no consent`. */
  scope: string;
  severity: SeverityFilter;
  state: StateFilter;
  query: string;
  selectedId: string | null;
  onSeverity: (value: SeverityFilter) => void;
  onState: (value: StateFilter) => void;
  onQuery: (value: string) => void;
  onSelect: (id: string) => void;
  /** The Source group; shown when `onSource` is given (Phase 6 runs). */
  source?: SourceFilter | undefined;
  onSource?: ((value: SourceFilter) => void) | undefined;
  /** The run had security probes (Deep): rows carry source badges and the probe footnote. */
  probes?: boolean | undefined;
}) {
  const titleId = useId();
  const searchId = useId();
  return (
    <Panel
      title={
        <>
          Security findings
          <span className="text-small font-normal text-text-3 tabular-nums">{String(total)}</span>
        </>
      }
      titleId={titleId}
      right={<span className="truncate text-small text-text-3">{scope}</span>}
    >
      <div className="border-b border-line px-4 py-3">
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filters">
          {onSource === undefined ? null : (
            <>
              <Chip
                label="All sources"
                count={counts.total}
                pressed={source === 'all'}
                onClick={() => {
                  onSource('all');
                }}
              />
              <Chip
                label="SAST"
                icon={CodeIcon}
                count={counts.source.sast}
                pressed={source === 'sast'}
                onClick={() => {
                  onSource('sast');
                }}
              />
              <Chip
                label="Crawl"
                icon={GlobeIcon}
                count={counts.source.crawl}
                pressed={source === 'crawl'}
                onClick={() => {
                  onSource('crawl');
                }}
              />
              <Chip
                label="Probe"
                icon={CrosshairIcon}
                count={counts.source.probe}
                pressed={source === 'probe'}
                onClick={() => {
                  onSource('probe');
                }}
              />
              <span aria-hidden className="mx-2 h-5 w-px bg-line-2" />
            </>
          )}
          <Chip
            label="All"
            count={counts.total}
            pressed={severity === 'all'}
            onClick={() => {
              onSeverity('all');
            }}
          />
          {SEVERITY_ORDER.map((entry: Severity) => (
            <Chip
              key={entry}
              label={SEVERITY_LABEL[entry]}
              count={counts.severity[entry]}
              pressed={severity === entry}
              onClick={() => {
                onSeverity(entry);
              }}
            />
          ))}
          <span aria-hidden className="mx-2 h-5 w-px bg-line-2" />
          <Chip
            label="Not rejected"
            count={counts.open}
            pressed={state === 'open'}
            onClick={() => {
              onState('open');
            }}
          />
          <Chip
            label="Counted"
            count={counts.counted ?? undefined}
            pressed={state === 'counted'}
            onClick={() => {
              onState('counted');
            }}
          />
          <Chip
            label="Unverified"
            count={counts.unverified}
            pressed={state === 'unverified'}
            onClick={() => {
              onState('unverified');
            }}
          />
          <Chip
            label="Rejected"
            count={counts.rejected}
            pressed={state === 'rejected'}
            onClick={() => {
              onState('rejected');
            }}
          />
        </div>
        <label htmlFor={searchId} className="relative mt-2.5 block">
          <span className="sr-only">Search findings</span>
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-text-3"
          />
          <input
            id={searchId}
            type="search"
            value={query}
            placeholder="Rule, file or URL"
            onChange={(event) => {
              onQuery(event.target.value);
            }}
            className="field h-[30px] pl-8 font-sans text-[13px]"
            data-testid="security-search"
          />
        </label>
      </div>
      <div
        aria-hidden
        className={`${COLUMNS} border-b border-line bg-bg-2 px-4 py-2 text-label font-semibold tracking-[0.04em] text-text-3 uppercase`}
      >
        <span>Severity</span>
        <span>Finding · rule · target</span>
        <span className="text-right">Conf.</span>
        <span>Verification</span>
        <span className="text-right">Score</span>
      </div>
      {load.status === 'error' ? (
        <p role="alert" className="border-b border-line px-4 py-3 text-small text-failed">
          The stored findings could not be read: {load.message}
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-small text-text-3">
          {load.status === 'loading'
            ? 'Loading the stored findings…'
            : load.status === 'error'
              ? 'Only the findings this window saw are listed.'
              : total === 0
                ? 'The scanner reported no security findings.'
                : source === 'probe' && counts.source.probe === 0
                  ? 'No probe findings in this run.'
                  : 'No finding matches these filters.'}
        </p>
      ) : (
        <ul data-testid="security-list">
          {rows.map((row) => {
            const selected = row.id === selectedId;
            const rejected = row.verification === 'llm_rejected';
            const cell = shareCell(row.share);
            return (
              <li key={row.id} className="border-b border-line">
                <button
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    onSelect(row.id);
                  }}
                  data-finding={row.id}
                  className={`security-row ${COLUMNS} w-full px-4 py-[9px] text-left ${selected ? 'bg-bg-3 shadow-[inset_2px_0_0_var(--color-accent)]' : ''}`}
                >
                  <SeverityLabel severity={row.severity} />
                  <span className="min-w-0">
                    <span className={`block truncate ${rejected ? 'text-text-2' : 'text-text'}`}>
                      {row.title}
                    </span>
                    <span className="mt-0.5 block">
                      <TargetLine row={row} badge={probes} />
                    </span>
                  </span>
                  <span
                    className={`text-right font-mono text-mono tabular-nums ${row.confidence === null || row.confidence < VERIFY_THRESHOLD ? 'text-text-2' : 'text-text'}`}
                  >
                    {row.confidence === null ? '–' : fixed2(row.confidence)}
                  </span>
                  <span>
                    <VerificationChip verification={row.verification} confidence={row.confidence} />
                  </span>
                  <span
                    className={`text-right font-mono text-mono tabular-nums ${cell.charged ? 'text-text' : 'text-text-3'}`}
                    aria-label={cell.label}
                  >
                    {cell.text}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="flex gap-2 px-4 py-3 text-small text-text-3">
        <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
        {probes && source === 'probe' ? (
          <span>
            Probe findings come from deterministic checks on real responses, with no model call.
            Each rule and target counts once. An ID manipulation finding without an ownership signal
            stays unverified and is not scored.
          </span>
        ) : (
          <span>
            Findings under 0.8 confidence are checked by the analyzer model with{' '}
            {String(VERIFY_CONTEXT_LINES)} lines of context on each side, while model calls remain.
            Each rule and target counts once.
            {probes
              ? ' Probe findings come from deterministic checks on real responses, with no model call; an ID manipulation finding without an ownership signal stays unverified and is not scored.'
              : ''}
          </span>
        )}
      </p>
    </Panel>
  );
}
