import { useEffect, useState } from 'react';
import { AppShell } from './app/AppShell';
import { BackendContext } from './app/backend';
import { HistoryContext } from './app/history';
import { type ViewName, testKeyOf, useNav } from './app/nav';
import { AuditConsentHost } from './components/AuditConsentHost';
import { ConsentHost } from './components/ConsentHost';
import { EngineFailurePanel } from './components/EngineFailurePanel';
import { engineCall, onEngineStatus } from './engine/client';
import type { HistoryBackend } from './engine/history-backend';
import { providersStore } from './engine/providers-store';
import type { RunBackend } from './engine/run-backend';
import { folderName } from './engine/run-state';
import { runStore, useRunStore } from './engine/run-store';
import {
  type EngineStatusPayload,
  type StatusView,
  describeFailure,
  describeStatus,
} from './engine/types';
import { Presence } from './motion/Presence';
import { ViewTransition } from './motion/ViewTransition';
import { DashboardScreen } from './screens/DashboardScreen';
import { HistoryScreen } from './screens/HistoryScreen';
import { RunViewScreen } from './screens/RunViewScreen';
import { SettingsScreen } from './screens/SettingsScreen';
import { TestDetailScreen } from './screens/TestDetailScreen';

const UNAVAILABLE: StatusView = { label: 'Unavailable', tone: 'failed', busy: false };
const PREVIEW: StatusView = { label: 'Preview', tone: 'neutral', busy: false, detail: 'demo data' };

/** Engine status from `engine://status`, with a quiet ping before the first event arrives. */
function useEngineStatus(enabled: boolean): {
  view: StatusView;
  status: EngineStatusPayload | undefined;
  setLastPingOk: (ok: boolean) => void;
} {
  const [status, setStatus] = useState<EngineStatusPayload>();
  const [lastPingOk, setLastPingOk] = useState<boolean>();

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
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
        // Outside the desktop shell there is no event bridge; the status stays as is.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enabled]);

  // Before the first status event, a ping result is the best evidence of the engine's state.
  const view =
    status !== undefined
      ? describeStatus(status)
      : lastPingOk === undefined
        ? describeStatus(undefined)
        : lastPingOk
          ? describeStatus({ state: 'running', instance: 0 })
          : UNAVAILABLE;
  return { view, status, setLastPingOk };
}

function Screen({ view, onPingReply }: { view: ViewName; onPingReply: (ok: boolean) => void }) {
  switch (view) {
    case 'dashboard':
      return <DashboardScreen />;
    case 'run':
      return <RunViewScreen />;
    case 'history':
      return <HistoryScreen />;
    case 'settings':
      return <SettingsScreen onPingReply={onPingReply} />;
    case 'test':
      return <TestDetailScreen />;
  }
}

export function App({ backend, history }: { backend: RunBackend; history: HistoryBackend }) {
  const preview = backend.kind === 'demo';
  const engine = useEngineStatus(!preview);
  const failure = describeFailure(engine.status);
  const view = useNav((state) => state.view);
  const historyRunId = useNav((state) => state.historyRunId);
  const testKey = useNav((state) => testKeyOf(state.test));
  const testRunId = useNav((state) => state.test?.runId);
  const chosenPath = useNav((state) => state.projectPath);
  const recent = useRunStore((state) => state.projects[0]);
  const shownRun = useRunStore((state) =>
    view === 'test'
      ? [state.current, ...state.history].find((run) => run?.runId === testRunId)
      : view !== 'run'
        ? undefined
        : historyRunId === null
          ? state.current
          : state.history.find((run) => run.runId === historyRunId),
  );
  const runLive = useRunStore((state) => state.current?.status === 'running');

  // Provider settings feed the top bar on every screen; the preview may have loaded them already.
  useEffect(() => {
    const providers = providersStore().getState();
    if (providers.status === 'idle') {
      void providers.load();
    }
  }, []);

  // Every run event goes to the store; it routes events to their run.
  useEffect(
    () =>
      backend.onRunEvent((envelope) => {
        runStore().getState().receive(envelope, Date.now());
      }),
    [backend],
  );

  const projectPath =
    shownRun === undefined || shownRun === null
      ? (chosenPath ?? recent?.path)
      : shownRun.target.projectPath;
  const projectName =
    projectPath !== undefined
      ? folderName(projectPath)
      : shownRun?.target.kind === 'attach'
        ? shownRun.target.url
        : undefined;

  return (
    <BackendContext.Provider value={backend}>
      <HistoryContext.Provider value={history}>
        <AppShell
          engine={preview ? PREVIEW : engine.view}
          runLive={runLive}
          projectName={projectName}
          projectPath={projectPath}
          banner={
            <Presence show={failure !== undefined} className="border-b border-line px-6 py-4">
              {failure === undefined ? null : <EngineFailurePanel failure={failure} />}
            </Presence>
          }
        >
          <ViewTransition
            viewKey={`${view}:${historyRunId ?? ''}:${testKey}`}
            className="min-h-full"
          >
            <Screen view={view} onPingReply={engine.setLastPingOk} />
          </ViewTransition>
        </AppShell>
        <ConsentHost />
        <AuditConsentHost />
      </HistoryContext.Provider>
    </BackendContext.Provider>
  );
}
