import { useEffect, useState } from 'react';
import { StatusPill } from './components/StatusPill';
import { LogoMark } from './components/icons';
import { APP_NAME } from './app-info';
import { engineCall, onEngineStatus } from './engine/client';
import { type EngineStatusPayload, type StatusView, describeStatus } from './engine/types';
import { PingScreen } from './PingScreen';
import { ViewTransition } from './motion/ViewTransition';

const UNAVAILABLE: StatusView = { label: 'Unavailable', tone: 'failed', busy: false };

export function App() {
  const [status, setStatus] = useState<EngineStatusPayload>();
  const [lastPingOk, setLastPingOk] = useState<boolean>();

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onEngineStatus((payload) => {
      setStatus(payload);
    })
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;
        // A quiet probe covers status events sent before this listener existed.
        engineCall('engine.ping', { message: 'probe' }).then(
          () => {
            setLastPingOk(true);
          },
          () => {
            setLastPingOk(false);
          },
        );
      })
      .catch(() => {
        // Outside the desktop shell there is no event bridge; the pill stays as is.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Before the first status event, a ping result is the best evidence of the engine's state.
  const view =
    status !== undefined
      ? describeStatus(status)
      : lastPingOk === undefined
        ? describeStatus(undefined)
        : lastPingOk
          ? describeStatus({ state: 'running', instance: 0 })
          : UNAVAILABLE;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex min-h-13 items-center justify-between border-b border-line px-5">
        <div className="flex items-center gap-2.5">
          <LogoMark />
          <span className="text-heading font-semibold tracking-[-0.01em]">{APP_NAME}</span>
        </div>
        <StatusPill view={view} />
      </header>
      <main className="flex flex-1 justify-center px-6 py-14">
        <ViewTransition viewKey="ping" animateInitial className="w-full max-w-[560px]">
          <PingScreen onReply={setLastPingOk} />
        </ViewTransition>
      </main>
    </div>
  );
}
