import { useState } from 'react';
import { useHistoryBackend } from '../app/history';
import { ViewTransition } from '../motion/ViewTransition';
import {
  type ProbeExchangeView,
  emptyBodyText,
  exchangeRefs,
  matchedLine,
  parseExchange,
  requestPath,
  responseHeaderRows,
  statusLine,
  visibleBodyLines,
} from '../ui/exchange';
import { PROBE_HEADER } from '../ui/probes';
import type { SecurityRow } from '../ui/security';
import { SEVERITY_TEXT } from '../ui/status-style';
import { useResource } from '../ui/use-resource';
import { LockIcon } from './icons';
import { SectionLabel } from './primitives';

const FLAG_ROW: Readonly<Record<SecurityRow['severity'], string>> = {
  critical: 'bg-failed/10 shadow-[inset_2px_0_0_var(--color-failed)]',
  high: 'bg-failed/10 shadow-[inset_2px_0_0_var(--color-failed)]',
  medium: 'bg-flaky/10 shadow-[inset_2px_0_0_var(--color-flaky)]',
  low: 'bg-text-2/10 shadow-[inset_2px_0_0_var(--color-text-2)]',
};

type Loaded =
  | { evidenceId: string; caption: string; exchange: ProbeExchangeView }
  | { evidenceId: string; caption: string; problem: string };

/** Reads the cited exchanges; one that cannot be read keeps its slot with the reason. */
async function loadExchanges(
  read: (evidenceId: string) => Promise<{ ok: boolean; text?: string; message?: string }>,
  refs: readonly { evidenceId: string; caption: string }[],
): Promise<Loaded[]> {
  return Promise.all(
    refs.map(async (ref): Promise<Loaded> => {
      try {
        const result = await read(ref.evidenceId);
        if (!result.ok || result.text === undefined) {
          return { ...ref, problem: result.message ?? 'This exchange is not available.' };
        }
        const exchange = parseExchange(result.text);
        return exchange === null
          ? { ...ref, problem: 'The stored evidence is not a recorded exchange.' }
          : { ...ref, exchange };
      } catch (error) {
        return {
          ...ref,
          problem: error instanceof Error ? error.message : 'This exchange could not be read.',
        };
      }
    }),
  );
}

/**
 * The recorded HTTP exchanges of a probe finding (DESIGN.md "HttpExchangeViewer"): a selector,
 * then request, response and body excerpt. Every value is a text node inside a `pre`-like block;
 * nothing is parsed as markup, so a reflected `<vrdct-…>` marker shows literally.
 */
export function HttpExchangeViewer({ runId, row }: { runId: string; row: SecurityRow }) {
  const history = useHistoryBackend();
  const refs = exchangeRefs(row.info);
  const key = refs.length === 0 ? null : `exchanges:${runId}:${row.id}`;
  const [loaded] = useResource(key, () =>
    loadExchanges(async (evidenceId) => {
      const result = await history.readEvidence(runId, evidenceId);
      if (!result.ok) {
        return { ok: false, message: result.message };
      }
      return result.content.type === 'text'
        ? { ok: true, text: result.content.text }
        : { ok: false, message: 'This evidence is not text.' };
    }, refs),
  );
  const [picked, setPicked] = useState(0);
  const items = loaded.status === 'ready' ? loaded.data : [];
  const index = Math.min(picked, Math.max(0, items.length - 1));
  const current = items[index];

  return (
    <div data-testid="http-exchanges">
      <div className="flex items-baseline justify-between">
        <SectionLabel>HTTP exchanges</SectionLabel>
        <span className="text-small text-text-3">
          {refs.length === 0
            ? 'none recorded'
            : `${String(refs.length)} recorded · up to 3 per finding`}
        </span>
      </div>
      {refs.length === 0 ? (
        <p className="mt-2 text-small text-text-3">This finding cites no recorded exchange.</p>
      ) : loaded.status === 'loading' ? (
        <p className="mt-2 text-small text-text-3">Loading the recorded exchanges…</p>
      ) : loaded.status === 'error' ? (
        <p role="alert" className="mt-2 text-small text-failed">
          The recorded exchanges could not be read: {loaded.message}
        </p>
      ) : (
        <>
          <ul
            className="mt-2.5 overflow-hidden rounded-card border border-line bg-bg-0"
            aria-label="Recorded exchanges"
          >
            {items.map((item, position) => {
              const exchange = 'exchange' in item ? item.exchange : null;
              const failed = exchange?.status !== null && (exchange?.status ?? 0) >= 500;
              return (
                <li key={item.evidenceId}>
                  <button
                    type="button"
                    aria-pressed={position === index}
                    onClick={() => {
                      setPicked(position);
                    }}
                    className={`security-row grid h-7 w-full grid-cols-[20px_44px_minmax(0,1fr)_40px] items-center gap-x-2 px-3 text-left font-mono text-[12px] ${position === index ? 'bg-bg-3' : ''}`}
                    data-exchange={String(position + 1)}
                  >
                    <span className="text-text-3 tabular-nums">{String(position + 1)}</span>
                    <span className="font-semibold text-text">{exchange?.method ?? '—'}</span>
                    <span className="truncate text-text-2">
                      {exchange === null ? 'not readable' : requestPath(exchange.url)}
                    </span>
                    <span
                      className={`text-right tabular-nums ${failed ? 'text-failed' : 'text-text'}`}
                    >
                      {exchange?.status === null || exchange === null
                        ? '—'
                        : String(exchange.status)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {current === undefined ? null : (
            <ViewTransition viewKey={current.evidenceId}>
              <div>
                <p className="mt-2.5 text-[13px] leading-5 text-text-2">{current.caption}</p>
                {'exchange' in current ? (
                  <ExchangeBlock exchange={current.exchange} row={row} />
                ) : (
                  <p role="alert" className="mt-2 text-small text-failed">
                    {current.problem}
                  </p>
                )}
              </div>
            </ViewTransition>
          )}
        </>
      )}
      <p className="mt-2.5 flex items-start gap-2 text-small text-text-3">
        <LockIcon aria-hidden className="mt-px size-3.5 shrink-0" />
        Shown as plain text, never rendered. Cookies, tokens and passwords are masked here, in
        stored findings and in exports; bodies are cut to 1 KB.
      </p>
    </div>
  );
}

const PART = 'px-3 py-2';
const PART_LABEL = 'font-sans text-label font-semibold tracking-[0.06em] text-text-3 uppercase';

export function ExchangeBlock({
  exchange,
  row,
}: {
  exchange: ProbeExchangeView;
  row: SecurityRow;
}) {
  const contentType = exchange.headers.find(([name]) => name === 'content-type')?.[1];
  const meta = [
    exchange.durationMs === null ? null : `${String(Math.round(exchange.durationMs))} ms`,
    contentType?.split(';')[0] ?? null,
  ].filter((part) => part !== null);
  const headers = responseHeaderRows(exchange, row.ruleId);
  const visible = visibleBodyLines(row.ruleId, exchange.body);
  const { lines } = visible;
  const withheldNote =
    visible.withheld === 'structure'
      ? 'structure only · another user’s values are not stored'
      : visible.withheld === 'keys'
        ? 'keys only · values withheld'
        : null;
  return (
    <div
      className="mt-2 divide-y divide-line overflow-hidden rounded-card border border-line bg-bg-0 font-mono text-[12px] leading-5"
      data-testid="exchange-block"
    >
      <div className={PART}>
        <p className={PART_LABEL}>Request</p>
        <p className="mt-0.5 break-all text-text">
          <span className="font-semibold">{exchange.method}</span> {requestPath(exchange.url)}
        </p>
        {exchange.probe === null ? null : (
          <dl className="mt-1 grid grid-cols-[176px_minmax(0,1fr)] gap-x-3">
            <dt className="text-text-3">{PROBE_HEADER}</dt>
            <dd className="break-all text-text-2">{exchange.probe}</dd>
          </dl>
        )}
      </div>
      <div className={PART}>
        <div className="flex items-baseline justify-between gap-3">
          <p className={PART_LABEL}>Response</p>
          {meta.length === 0 ? null : <p className="text-[11px] text-text-3">{meta.join(' · ')}</p>}
        </div>
        <p className="mt-0.5 font-semibold text-text">{statusLine(exchange.status)}</p>
        {headers.length === 0 ? null : (
          <dl className="mt-1">
            {headers.map((header) => (
              <div
                key={header.name}
                className={`-mx-3 grid grid-cols-[176px_minmax(0,1fr)] gap-x-3 px-3 ${header.flagged ? FLAG_ROW[row.severity] : ''}`}
              >
                <dt className="text-text-3">{header.name}</dt>
                <dd
                  className={`break-all ${header.value === null ? 'text-text-3' : 'text-text-2'}`}
                >
                  {header.value ?? '(not sent)'}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      <div className={lines.length === 0 ? PART : 'pt-2'}>
        <div
          className={`flex items-baseline justify-between gap-3 ${lines.length === 0 ? '' : 'px-3'}`}
        >
          <p className={PART_LABEL}>Body excerpt</p>
          {lines.length === 0 ? null : (
            <p className="text-[11px] text-text-3">
              {withheldNote ??
                `lines 1–${String(lines.length)} · redacted${exchange.truncated ? ' · cut to 1 KB' : ''}`}
            </p>
          )}
        </div>
        {lines.length === 0 ? (
          <p className="mt-0.5 font-sans text-small text-text-3">
            {visible.withheld === 'all'
              ? 'Body withheld: ID manipulation evidence keeps only the record’s structure.'
              : emptyBodyText(exchange)}
          </p>
        ) : (
          <div className="mt-1 overflow-x-auto pb-2">
            <pre className="min-w-max" data-testid="exchange-body">
              {lines.map((line, position) => {
                const flagged = matchedLine(row.ruleId, line);
                return (
                  <div
                    key={position}
                    className={`flex ${flagged ? FLAG_ROW[row.severity] : ''}`}
                    aria-current={flagged ? 'true' : undefined}
                  >
                    <span
                      className={`w-10 shrink-0 pr-3 text-right tabular-nums select-none ${flagged ? SEVERITY_TEXT[row.severity] : 'text-text-3'}`}
                    >
                      {String(position + 1)}
                    </span>
                    <span className="pr-4 whitespace-pre text-text">
                      {line === '' ? ' ' : line}
                    </span>
                  </div>
                );
              })}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
