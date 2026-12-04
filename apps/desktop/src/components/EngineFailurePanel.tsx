import { useId, useState } from 'react';
import type { EngineFailureView } from '../engine/types';
import { Presence } from '../motion/Presence';
import { Button } from './Button';
import { ChevronIcon, CrossIcon } from './icons';

/**
 * The engine's terminal failure: what happened, and the end of its stderr (redacted by the
 * shell) behind a disclosure, so the diagnostic is one click away without crowding the page.
 */
export function EngineFailurePanel({ failure }: { failure: EngineFailureView }) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const outputId = useId();
  const { message, exitCode, stderrTail } = failure;

  return (
    <section
      role="alert"
      aria-labelledby={titleId}
      className="rounded-panel border border-failed/40 bg-failed/6 p-5"
      data-testid="engine-failure"
    >
      <div className="flex items-center gap-2">
        <span className="grid size-5 place-items-center rounded-full bg-failed/14 text-failed">
          <CrossIcon className="size-3" />
        </span>
        <h2 id={titleId} className="text-heading font-semibold">
          Engine stopped
        </h2>
        {exitCode === undefined ? null : (
          <span className="ml-auto rounded-chip bg-failed/14 px-1.5 py-0.5 font-mono text-mono text-failed tabular-nums">
            exit {exitCode}
          </span>
        )}
      </div>
      <p className="mt-3 text-text-2">{message}</p>
      <p className="mt-1 text-small text-text-3">
        Verdict stopped restarting it. Restart the app to try again.
      </p>

      {stderrTail === undefined ? (
        <p className="mt-4 text-small text-text-3">The engine wrote nothing to its error output.</p>
      ) : (
        <>
          <Button
            variant="ghost"
            size="sm"
            className="mt-3 -ml-2.5"
            icon={<ChevronIcon className="disclosure-chevron size-3.5" data-open={open} />}
            aria-expanded={open}
            aria-controls={outputId}
            onClick={() => {
              setOpen((value) => !value);
            }}
          >
            {open ? 'Hide engine output' : 'Show engine output'}
          </Button>
          <Presence show={open} className="mt-2">
            <div id={outputId}>
              <div className="flex items-baseline justify-between gap-4">
                <span className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
                  stderr · last lines
                </span>
                <span className="text-small text-text-3">Secrets are masked</span>
              </div>
              <pre
                tabIndex={0}
                aria-label="Engine error output"
                className="mt-2 max-h-64 overflow-auto rounded-card border border-line bg-bg-0 p-3 font-mono text-mono break-words whitespace-pre-wrap text-text-2"
              >
                {stderrTail}
              </pre>
            </div>
          </Presence>
        </>
      )}
    </section>
  );
}
