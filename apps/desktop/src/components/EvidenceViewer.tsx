import { useMemo, useState } from 'react';
import type { EvidenceReadResult } from '../engine/history-types';
import type { Resource } from '../ui/use-resource';
import { Button } from './Button';
import { imageSource } from './ScreenshotFrame';

/** Lines shown at first and per "Show more"; a log never renders more than `MAX_LINES`. */
export const PAGE_LINES = 400;
export const MAX_LINES = 4000;
/** Characters kept per line, so one minified line cannot stall layout. */
export const MAX_LINE_CHARS = 2000;

/** The first `limit` lines of a text, each capped; how many lines exist in total. */
export function visibleLines(text: string, limit: number): { lines: string[]; total: number } {
  const all = text.replace(/\r\n/g, '\n').split('\n');
  if (all.at(-1) === '') {
    all.pop();
  }
  return {
    lines: all
      .slice(0, limit)
      .map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} …` : line)),
    total: all.length,
  };
}

/**
 * The content of one evidence item: a capped, paged log (plain text, never markup) or an image.
 */
export function EvidenceViewer({ content }: { content: Resource<EvidenceReadResult> }) {
  const [limit, setLimit] = useState(PAGE_LINES);
  const result = content.status === 'ready' ? content.data : undefined;
  const text = result?.ok === true && result.content.type === 'text' ? result.content : undefined;
  const view = useMemo(
    () => (text === undefined ? undefined : visibleLines(text.text, limit)),
    [text, limit],
  );

  if (content.status === 'loading') {
    return <p className="px-4 py-6 text-small text-text-3">Loading evidence…</p>;
  }
  if (content.status === 'error') {
    return (
      <p role="alert" className="px-4 py-6 text-small text-failed">
        {content.message}
      </p>
    );
  }
  if (result?.ok === false) {
    return <p className="px-4 py-6 text-small text-text-3">{result.message}</p>;
  }
  const src = imageSource(result);
  if (src !== undefined) {
    return (
      <div className="p-4">
        <img src={src} alt="Evidence" className="max-h-[520px] rounded-card border border-line" />
      </div>
    );
  }
  if (view === undefined || text === undefined) {
    return null;
  }
  const shown = view.lines.length;
  const more = Math.min(view.total, MAX_LINES) - shown;
  return (
    <div data-testid="evidence-text">
      <pre className="max-h-[460px] overflow-auto bg-bg-0 px-4 py-3 font-mono text-mono whitespace-pre text-text-2">
        {view.lines.join('\n')}
      </pre>
      {more > 0 || view.total > MAX_LINES || text.truncated ? (
        <div className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-2 text-small text-text-3">
          <span>
            Showing {String(shown)} of {String(view.total)} lines
            {text.truncated ? ' · cut at the size cap by the engine' : ''}
          </span>
          {more > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setLimit((value) => Math.min(MAX_LINES, value + PAGE_LINES));
              }}
            >
              Show {String(Math.min(PAGE_LINES, more))} more
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
