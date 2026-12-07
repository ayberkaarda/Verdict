import { useId } from 'react';
import type { AuditStatus, AuditSummary } from '../engine/audit-types';
import { ViewTransition } from '../motion/ViewTransition';
import { type AuditBlockState, type FindingsLoad, type SecurityRow } from '../ui/security';
import { Button } from './Button';
import { SeverityLabel } from './FindingBadges';
import { DashIcon, PackageIcon, WarningIcon } from './icons';
import { Panel } from './primitives';
import { TargetLine, shareCell } from './SecurityFindingList';

const ADVISORY_COLUMNS = 'grid grid-cols-[92px_minmax(0,1fr)_120px_52px] items-center gap-x-3.5';

function StateChip({ state }: { state: AuditBlockState }) {
  if (state.kind === 'ran') {
    return (
      <span className="inline-flex h-6 items-center gap-1.5 rounded-chip bg-warn/14 px-2 text-small font-semibold text-warn">
        <WarningIcon aria-hidden className="size-3.5" strokeWidth={2.2} />
        {state.chip}
      </span>
    );
  }
  return (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-chip bg-bg-3 px-2 text-small font-semibold text-text-2">
      {state.kind === 'failed' ? (
        <WarningIcon aria-hidden className="size-3.5 text-warn" strokeWidth={2.2} />
      ) : (
        <DashIcon aria-hidden className="size-3.5" strokeWidth={2.2} />
      )}
      {state.chip}
    </span>
  );
}

function IconTile({ state }: { state: AuditBlockState }) {
  if (state.kind === 'no_consent') {
    return (
      <span className="grid size-9 shrink-0 place-items-center rounded-card bg-bg-3 text-text-2">
        <PackageIcon aria-hidden className="size-[18px]" />
      </span>
    );
  }
  if (state.kind === 'registry_changed' || state.kind === 'failed') {
    return (
      <span className="grid size-9 shrink-0 place-items-center rounded-card bg-warn/14 text-warn">
        <WarningIcon aria-hidden className="size-[18px]" />
      </span>
    );
  }
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-card bg-bg-3 text-text-3">
      <DashIcon aria-hidden className="size-[18px]" />
    </span>
  );
}

function sourceWords(status: AuditStatus): string {
  switch (status.registry?.source) {
    case 'env':
      return 'from npm_config_registry';
    case 'project_npmrc':
      return 'from .npmrc';
    case 'project_yarnrc':
      return 'from .yarnrc';
    case 'user_npmrc':
      return 'from your user .npmrc';
    case 'default':
    case undefined:
      return 'the package manager default';
  }
}

/** What the advisory table says when it has no rows: only a consistent, loaded result is "none". */
function emptyAdvisories(load: FindingsLoad, reported: number | undefined): string {
  if (load.status === 'loading') {
    return 'Loading the stored advisories…';
  }
  if (load.status === 'error') {
    return 'The stored advisories could not be read.';
  }
  if (reported !== undefined && reported > 0) {
    return `The audit reported ${reported.toLocaleString('en-US')} ${reported === 1 ? 'advisory' : 'advisories'}, but none is among the stored findings.`;
  }
  return 'No advisories above info level.';
}

/** A completed audit: only what this run recorded (command, registry, advisories). */
function Ran({
  state,
  audit,
  advisories,
  load,
}: {
  state: AuditBlockState;
  audit: AuditSummary | undefined;
  advisories: readonly SecurityRow[];
  load: FindingsLoad;
}) {
  const meta = [
    state.command,
    audit?.registryOrigin === undefined ? null : `to ${audit.registryOrigin}`,
  ].filter((part): part is string => part !== null);
  return (
    <div>
      <p className="flex flex-wrap gap-x-2 px-4 py-3 font-mono text-mono text-text-2">
        {meta.map((part, index) => (
          <span key={part}>
            {index === 0 ? null : <span className="mr-2 text-text-3">·</span>}
            {part}
          </span>
        ))}
      </p>
      <div
        aria-hidden
        className={`${ADVISORY_COLUMNS} border-y border-line bg-bg-2 px-4 py-2 text-label font-semibold tracking-[0.04em] text-text-3 uppercase`}
      >
        <span>Severity</span>
        <span>Advisory · rule · package · path</span>
        <span>Fixed in</span>
        <span className="text-right">Score</span>
      </div>
      {advisories.length === 0 ? (
        <p
          className="px-4 py-4 text-small text-text-3"
          role={load.status === 'error' ? 'alert' : undefined}
        >
          {emptyAdvisories(load, audit?.advisories)}
        </p>
      ) : (
        <ul>
          {advisories.map((row) => {
            const cell = shareCell(row.share);
            return (
              <li
                key={row.id}
                className={`${ADVISORY_COLUMNS} border-b border-line px-4 py-[9px] last:border-b-0`}
              >
                <SeverityLabel severity={row.severity} />
                <span className="min-w-0">
                  <span className="block truncate text-text">{row.title}</span>
                  <span className="mt-0.5 block">
                    <TargetLine row={row} />
                  </span>
                </span>
                <span className="truncate font-mono text-mono text-text-2">
                  {row.info?.fixedIn ?? '–'}
                </span>
                <span
                  className={`text-right font-mono text-mono tabular-nums ${cell.charged ? 'text-text' : 'text-text-3'}`}
                  aria-label={cell.label}
                >
                  {cell.text}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <p className="border-t border-line px-4 py-3 text-small text-text-3">
        Advisories are deterministic and count like scanner findings, under rule{' '}
        <code className="font-mono text-text-2">deps.advisory:&lt;id&gt;</code> with the package as
        target.
      </p>
    </div>
  );
}

/**
 * The dependency audit of a run (DESIGN.md "DependencyAuditBlock"): the advisories when it ran,
 * otherwise why not, that a skipped audit never lowers the score, and the consent dialog when
 * consent is what is missing.
 */
export function DependencyAuditBlock({
  state,
  audit,
  status,
  advisories,
  load = { status: 'ready' },
  onConsent,
  className,
}: {
  state: AuditBlockState;
  audit: AuditSummary | undefined;
  /** The project's audit status now, for the registry comparison of the changed state. */
  status?: AuditStatus | undefined;
  advisories: readonly SecurityRow[];
  /** Whether the stored findings (and so the advisories) are loaded. */
  load?: FindingsLoad | undefined;
  /** Opens the consent dialog; absent when the project folder is not known here. */
  onConsent?: (() => void) | undefined;
  className?: string;
}) {
  const titleId = useId();
  const changed = state.kind === 'registry_changed';
  return (
    <Panel
      title={
        <>
          Dependency audit
          <StateChip state={state} />
        </>
      }
      titleId={titleId}
      className={className}
    >
      <ViewTransition viewKey={state.kind}>
        {state.kind === 'ran' ? (
          <Ran state={state} audit={audit} advisories={advisories} load={load} />
        ) : (
          <div className="flex gap-4 px-4 py-4" data-audit-state={state.kind}>
            <IconTile state={state} />
            <div className="min-w-0">
              <p className="font-semibold text-text">{state.title}</p>
              <p className="mt-1 max-w-[72ch] text-[14px] leading-[22px] text-text-2">
                {state.body}
              </p>
              {changed && status !== undefined && status.consent !== null ? (
                <dl className="mt-3 grid max-w-[560px] grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-card bg-bg-2 px-3.5 py-2.5 text-small">
                  <dt className="text-text-3">Consent for</dt>
                  <dd className="truncate font-mono text-text-2">
                    {status.consent.registryOrigin}
                  </dd>
                  <dt className="text-text-3">Project now uses</dt>
                  <dd className="truncate text-text-2">
                    <span className="font-mono text-text">
                      {status.registry?.origin ?? 'an unresolved registry'}
                    </span>{' '}
                    {sourceWords(status)}
                  </dd>
                </dl>
              ) : null}
              <p className="mt-2.5 flex items-center gap-2 text-small text-text-3">
                <DashIcon aria-hidden className="size-3.5 shrink-0" />
                Not counted. A skipped audit never lowers the score.
              </p>
              {state.action === undefined || onConsent === undefined ? null : (
                <Button
                  variant="secondary"
                  size="sm"
                  className="mt-3.5"
                  onClick={onConsent}
                  data-testid="audit-consent-open"
                >
                  {state.action === 'enable'
                    ? 'Enable dependency audit…'
                    : 'Review the new registry…'}
                </Button>
              )}
            </div>
          </div>
        )}
      </ViewTransition>
    </Panel>
  );
}
