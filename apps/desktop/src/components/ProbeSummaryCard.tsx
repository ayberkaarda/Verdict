import { type ReactNode, useId } from 'react';
import { useNav } from '../app/nav';
import { ViewTransition } from '../motion/ViewTransition';
import { clock } from '../ui/format';
import {
  ORIGIN_STATUS,
  PROBE_REQUEST_CAP,
  PROBE_STATUS,
  type ProbeCardView,
  type ProbeOriginRow,
  nextRunPrefill,
} from '../ui/probes';
import { Button } from './Button';
import { CrosshairIcon, DashIcon, InfoIcon } from './icons';
import { ProbeChip } from './ProbeChips';

const PROBE_COLUMNS = 'grid grid-cols-[minmax(0,1fr)_150px_92px_56px] items-center gap-x-3';

function headerChip(view: ProbeCardView) {
  switch (view.phase) {
    case 'probing':
      return <ProbeChip style={PROBE_STATUS.running} label="Probing" testId="probe-card-chip" />;
    case 'waiting':
      return <ProbeChip style={PROBE_STATUS.queued} label={view.chip} testId="probe-card-chip" />;
    case 'completed':
      return <ProbeChip style={PROBE_STATUS.completed} testId="probe-card-chip" />;
    case 'incomplete':
      return (
        <ProbeChip style={PROBE_STATUS.incomplete} label={view.chip} testId="probe-card-chip" />
      );
    case 'not_run':
      return <ProbeChip style={PROBE_STATUS.not_run} testId="probe-card-chip" />;
  }
}

function barTone(view: ProbeCardView): string {
  return view.phase === 'probing'
    ? 'bg-accent'
    : view.phase === 'incomplete'
      ? 'bg-warn'
      : 'bg-[#5C6673]';
}

function Cell({ children }: { children: ReactNode }) {
  return <div className="min-w-0 px-4 py-3">{children}</div>;
}

/**
 * RunView › Security: the security probes of a Deep run (DESIGN.md "ProbeSummaryCard"). Request
 * use against the shared cap, findings, the origins and how each was decided, and each probe's
 * status with its reason, all as recorded. History's run detail uses the same card.
 */
export function ProbeSummaryCard({
  view,
  projectFolder,
}: {
  view: ProbeCardView;
  /** The run's own project folder when this window knows it (never looked up by name). */
  projectFolder?: string | undefined;
}) {
  const titleId = useId();
  const openDashboardWith = useNav((state) => state.openDashboardWith);
  const authoriseNext = (origin: string) => {
    openDashboardWith(nextRunPrefill(origin, projectFolder));
  };
  const share = view.requests === null ? null : Math.min(1, view.requests / PROBE_REQUEST_CAP);
  // The total is recorded with the probe summary; what counted needs the loaded findings and
  // the scorer's breakdown, and stays open (never zero) until they are there.
  const { total, counted: countedRows, unverified } = view.findings;
  const counted =
    view.phase === 'probing' || view.phase === 'waiting'
      ? 'so far, scored when the run ends'
      : total === 0
        ? 'none recorded'
        : countedRows === null || unverified === null
          ? 'counting loads with the findings'
          : `${String(countedRows)} counted, ${String(unverified)} unverified`;

  return (
    <section
      aria-labelledby={titleId}
      className="overflow-hidden rounded-panel border border-line bg-bg-1"
      data-testid="probe-card"
      data-phase={view.phase}
    >
      <header className="flex min-h-12 items-center gap-3 border-b border-line px-4">
        <CrosshairIcon aria-hidden className="size-4 text-text-2" />
        <h2 id={titleId} className="text-[14px] leading-5 font-semibold">
          Security probes
        </h2>
        {headerChip(view)}
      </header>
      <ViewTransition viewKey={view.phase}>
        <div>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] divide-x divide-line border-b border-line">
            <Cell>
              <p className="text-small text-text-2">Probe requests</p>
              <p className="mt-1 flex items-baseline gap-1.5">
                <span className="text-[24px] leading-7 font-semibold text-text tabular-nums">
                  {view.requests === null ? '—' : String(view.requests)}
                </span>
                <span className="text-small text-text-3">
                  of {String(PROBE_REQUEST_CAP)}, shared by all origins
                </span>
              </p>
              <div aria-hidden className="mt-2 h-1 overflow-hidden rounded-full bg-bg-3">
                {share === null ? null : (
                  <div
                    className={`bar-fill bar-grow h-full rounded-full ${barTone(view)}`}
                    style={{ transform: `scaleX(${String(share)})` }}
                  />
                )}
              </div>
            </Cell>
            <Cell>
              <p className="text-[24px] leading-7 font-semibold text-text tabular-nums">
                {String(view.findings.total)}
              </p>
              <p className="text-small text-text-2">
                probe {view.findings.total === 1 ? 'finding' : 'findings'}
              </p>
              <p className="text-small text-text-3">{counted}</p>
            </Cell>
            <Cell>
              <p className="text-[24px] leading-7 font-semibold text-text tabular-nums">
                {view.probed === null ? '—' : String(view.probed)}
              </p>
              <p className="text-small text-text-2">
                {view.probed === 1 ? 'origin probed' : 'origins probed'}
              </p>
              <p className="text-small text-text-3">{view.probedNote}</p>
            </Cell>
            <Cell>
              <p className="font-mono text-[24px] leading-7 font-medium text-text tabular-nums">
                {view.spentMs === null ? '—' : clock(view.spentMs)}
              </p>
              <p className="text-small text-text-2">of the {clock(view.shareMs)} probing share</p>
              <p className="text-small text-text-3">
                user agent <span className="font-mono">Verdict-Probe</span>
              </p>
            </Cell>
          </div>

          {view.notAuthorised === null ? null : (
            <div
              className="flex flex-wrap items-start gap-4 border-b border-line px-4 py-4"
              data-testid="probe-not-authorised"
            >
              <div className="grid size-9 shrink-0 place-items-center rounded-card bg-bg-3 text-text-3">
                <DashIcon aria-hidden className="size-[18px]" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-text">
                  Not run: no origin was authorised for probing
                </p>
                <p className="mt-1 max-w-[80ch] text-text-2">
                  {view.notAuthorised.declined
                    ? `You chose Not this run for ${view.notAuthorised.origin}, so Verdict sent no probe requests.`
                    : `${view.notAuthorised.origin} was not answered before probing started, so Verdict sent no probe requests.`}{' '}
                  Authorisation is never stored, so the next Deep run asks again before it starts.
                </p>
                <p className="mt-1.5 flex items-center gap-1.5 text-small text-text-3">
                  <DashIcon aria-hidden className="size-3.5" />
                  Not counted. Probes that did not run never lower the score or mark it partial.
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                icon={<CrosshairIcon />}
                onClick={() => {
                  if (view.notAuthorised !== null) {
                    authoriseNext(view.notAuthorised.origin);
                  }
                }}
                data-testid="probe-authorise-next"
              >
                Authorise on the next run
              </Button>
            </div>
          )}

          <div className="grid min-[1180px]:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
            <div className="min-w-0 border-b border-line min-[1180px]:border-r min-[1180px]:border-b-0">
              <p className="border-b border-line px-4 py-2.5 text-small">
                <span className="font-semibold text-text">Origins</span>{' '}
                <span className="text-text-3">authorisation in this run</span>
              </p>
              {view.origins.length === 0 ? (
                <p className="px-4 py-3 text-small text-text-3">
                  {view.phase === 'waiting' || view.phase === 'probing'
                    ? 'The origins in scope are recorded when probing starts.'
                    : 'No origin was recorded.'}
                </p>
              ) : (
                <ul data-testid="probe-origins">
                  {view.origins.map((row) => (
                    <OriginRow key={row.origin} row={row} onNext={authoriseNext} />
                  ))}
                </ul>
              )}
            </div>
            <div className="min-w-0">
              <p className="border-b border-line px-4 py-2.5 text-small">
                <span className="font-semibold text-text">Probes</span>{' '}
                <span className="text-text-3">in run order, one request at a time</span>
              </p>
              <div
                aria-hidden
                className={`${PROBE_COLUMNS} border-b border-line bg-bg-2 px-4 py-2 text-label font-semibold tracking-[0.04em] text-text-3 uppercase`}
              >
                <span>Probe · rule</span>
                <span>Status</span>
                <span className="text-right">Requests</span>
                <span className="text-right">Found</span>
              </div>
              <ul data-testid="probe-table">
                {view.probes.map((row) => {
                  const fill =
                    row.requests === null ? null : Math.min(1, row.requests / row.info.cap);
                  return (
                    <li
                      key={row.info.id}
                      className={`${PROBE_COLUMNS} border-b border-line px-4 py-2.5 last:border-b-0 ${row.status === 'running' ? 'bg-accent/4' : ''}`}
                      data-probe={row.info.id}
                      data-status={row.status ?? 'unreported'}
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-medium text-text">
                          {row.info.label}
                        </span>
                        <span className="block truncate font-mono text-[11px] text-text-3">
                          {row.info.ruleId}
                        </span>
                      </span>
                      <span className="min-w-0">
                        {row.status === null ? (
                          <span className="text-small text-text-3">reported at the end</span>
                        ) : (
                          <ProbeChip style={PROBE_STATUS[row.status]} />
                        )}
                        {row.reason === null ? null : (
                          <span className="mt-0.5 block text-small leading-4 text-text-3">
                            {row.reason}
                          </span>
                        )}
                      </span>
                      <span className="text-right">
                        <span className="font-mono text-mono text-text tabular-nums">
                          {row.requests === null ? '—' : String(row.requests)}
                          <span className="text-text-3"> / {String(row.info.cap)}</span>
                        </span>
                        <span
                          aria-hidden
                          className="mt-1 ml-auto block h-[3px] w-16 overflow-hidden rounded-full bg-bg-3"
                        >
                          {fill === null ? null : (
                            <span
                              className={`bar-fill bar-grow block h-full rounded-full ${row.status === 'incomplete' ? 'bg-warn' : 'bg-[#5C6673]'}`}
                              style={{ transform: `scaleX(${String(fill)})` }}
                            />
                          )}
                        </span>
                      </span>
                      <span
                        className={`text-right font-mono tabular-nums ${row.findings === null ? 'text-text-3' : 'text-text'}`}
                      >
                        {row.findings === null ? '—' : String(row.findings)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
          <p className="flex gap-2 border-t border-line px-4 py-3 text-small text-text-3">
            <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
            <span data-testid="probe-card-footer">{view.footer}</span>
          </p>
        </div>
      </ViewTransition>
    </section>
  );
}

function OriginRow({ row, onNext }: { row: ProbeOriginRow; onNext: (origin: string) => void }) {
  return (
    <li
      className="grid grid-cols-[136px_minmax(0,1fr)] items-start gap-x-3 border-b border-line px-4 py-2.5 last:border-b-0"
      data-origin-status={row.status}
    >
      <span>
        <ProbeChip style={ORIGIN_STATUS[row.status]} />
      </span>
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-2">
          <span className="truncate font-mono text-mono text-text">{row.origin}</span>
          {row.tag === null ? null : (
            <span className="rounded-chip bg-bg-3 px-1.5 font-mono text-[11px] text-text-2">
              {row.tag}
            </span>
          )}
        </span>
        <span className="mt-0.5 block text-small text-text-2">{row.note}</span>
        {row.next ? (
          <button
            type="button"
            className="link mt-0.5 text-small"
            onClick={() => {
              onNext(row.origin);
            }}
          >
            Authorise on the next run
          </button>
        ) : null}
      </span>
    </li>
  );
}
