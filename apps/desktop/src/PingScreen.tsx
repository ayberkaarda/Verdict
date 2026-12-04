import type { ResultOf } from '@verdict/shared';
import { useRef, useState } from 'react';
import { Button } from './components/Button';
import { ArrowIcon, CheckIcon, CrossIcon, PulseIcon } from './components/icons';
import { EngineCallError, engineCall } from './engine/client';
import { type EngineCallFailure, toEngineCallFailure } from './engine/types';
import { Presence } from './motion/Presence';
import { ViewTransition } from './motion/ViewTransition';

type PingOutcome =
  | { kind: 'ok'; attempt: number; reply: ResultOf<'engine.ping'>; roundTripMs: number }
  | { kind: 'error'; attempt: number; failure: EngineCallFailure };

const PATH = ['renderer', 'engine_call', 'Rust shell', 'sidecar', 'core'];

export function PingScreen({ onReply }: { onReply: (ok: boolean) => void }) {
  const [outcome, setOutcome] = useState<PingOutcome>();
  const [pending, setPending] = useState(false);
  const attempts = useRef(0);

  const ping = async () => {
    attempts.current += 1;
    const attempt = attempts.current;
    setPending(true);
    const started = performance.now();
    try {
      const reply = await engineCall('engine.ping', { message: 'ping' });
      setOutcome({
        kind: 'ok',
        attempt,
        reply,
        roundTripMs: performance.now() - started,
      });
      onReply(true);
    } catch (error) {
      const failure = error instanceof EngineCallError ? error.failure : toEngineCallFailure(error);
      setOutcome({ kind: 'error', attempt, failure });
      onReply(false);
    } finally {
      setPending(false);
    }
  };

  return (
    <section aria-labelledby="ping-title">
      <p className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">Engine</p>
      <h1 id="ping-title" className="mt-2 text-title font-semibold tracking-[-0.01em]">
        Ping the engine
      </h1>
      <p className="mt-2 max-w-[52ch] text-text-2">
        Sends <code className="font-mono text-mono text-text">engine.ping</code> through the
        shell&apos;s only command to the Node sidecar and back, validated against the shared
        contract on the way.
      </p>

      <div className="mt-6 rounded-panel border border-line bg-bg-1 p-5">
        <ol aria-label="Call path" className="flex flex-wrap items-center gap-1.5">
          {PATH.map((hop, index) => (
            <li key={hop} className="flex items-center gap-1.5">
              {index > 0 ? <ArrowIcon className="size-3 text-text-3" /> : null}
              <span className="rounded-chip bg-bg-3 px-1.5 py-0.5 font-mono text-mono text-text-2">
                {hop}
              </span>
            </li>
          ))}
        </ol>
        <div className="mt-5 flex items-center gap-2">
          <Button
            variant="primary"
            icon={<PulseIcon />}
            busy={pending}
            data-testid="ping-button"
            onClick={() => {
              void ping();
            }}
          >
            Ping engine
          </Button>
          <Button
            variant="ghost"
            disabled={outcome === undefined || pending}
            onClick={() => {
              setOutcome(undefined);
            }}
          >
            Clear
          </Button>
        </div>
      </div>

      <Presence show={outcome !== undefined} className="mt-4">
        {outcome === undefined ? null : (
          <ViewTransition viewKey={String(outcome.attempt)}>
            <PingResult outcome={outcome} />
          </ViewTransition>
        )}
      </Presence>
    </section>
  );
}

function PingResult({ outcome }: { outcome: PingOutcome }) {
  if (outcome.kind === 'error') {
    const { failure } = outcome;
    return (
      <div
        className="rounded-panel border border-failed/40 bg-failed/6 p-5"
        role="alert"
        data-testid="ping-error"
      >
        <div className="flex items-center gap-2">
          <span className="grid size-5 place-items-center rounded-full bg-failed/14 text-failed">
            <CrossIcon className="size-3" />
          </span>
          <h2 className="text-heading font-semibold">Call failed</h2>
          <span className="ml-auto rounded-chip bg-failed/14 px-1.5 py-0.5 font-mono text-mono text-failed">
            {failure.code}
          </span>
        </div>
        <p className="mt-3 text-text-2">{failure.message}</p>
        {failure.engine === undefined ? null : (
          <p className="mt-2 font-mono text-mono text-text-3">engine error {failure.engine.code}</p>
        )}
      </div>
    );
  }

  const { reply, roundTripMs } = outcome;
  const rows: [string, string][] = [
    ['message', reply.message],
    ['engine version', reply.engineVersion],
    ['received at', new Date(reply.receivedAt).toLocaleTimeString()],
  ];
  return (
    <div className="rounded-panel border border-line bg-bg-1 p-5" data-testid="ping-result">
      <div className="flex items-center gap-2">
        <span className="grid size-5 place-items-center rounded-full bg-passed/14 text-passed">
          <CheckIcon className="size-3" />
        </span>
        <h2 className="text-heading font-semibold">Reply received</h2>
        <span className="ml-auto font-mono text-mono text-text-2 tabular-nums">
          {roundTripMs.toFixed(1)} ms
        </span>
      </div>
      <dl className="mt-4 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-small text-text-3">{label}</dt>
            <dd className="font-mono text-mono text-text tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
