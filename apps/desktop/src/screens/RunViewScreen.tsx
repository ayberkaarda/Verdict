import { useMemo, useState } from 'react';
import { answerLlmFallback, errorMessage, useBackend } from '../app/backend';
import { useHistoryBackend } from '../app/history';
import { useNav } from '../app/nav';
import { Button } from '../components/Button';
import { FindingList, findingRows } from '../components/FindingList';
import { HealthPanel } from '../components/HealthPanel';
import { BackIcon, PlayIcon, StopIcon } from '../components/icons';
import { LiveLog } from '../components/LiveLog';
import { LlmFallbackDialog } from '../components/LlmFallbackDialog';
import { PhaseBar } from '../components/PhaseBar';
import { ServiceChip, StatusChip, Tag } from '../components/primitives';
import { LocalityBadge } from '../components/ProviderBadges';
import { TestTable } from '../components/TestTable';
import {
  type RunState,
  elapsedMs,
  endReason,
  llmCallsUsed,
  llmFallbackMessage,
  projectNameOf,
} from '../engine/run-state';
import { useProviders } from '../engine/providers-store';
import { useRunStore } from '../engine/run-store';
import { clock, runLabel, wallTime } from '../ui/format';
import { resultsByTestId, runStateFromDetail } from '../ui/history-view';
import { modeInfo } from '../ui/modes';
import { ROLE_INFO } from '../ui/providers';
import type { DisplayStatus } from '../ui/status-style';
import { useNow } from '../ui/use-now';
import { useResource } from '../ui/use-resource';

/** RunView: the current run live, or a finished run from History read-only. */
export function RunViewScreen() {
  const historyRunId = useNav((state) => state.historyRunId);
  const current = useRunStore((state) => state.current);
  const fromHistory = useRunStore((state) =>
    historyRunId === null ? undefined : state.history.find((run) => run.runId === historyRunId),
  );
  const run = historyRunId === null ? current : (fromHistory ?? null);

  if (run === null) {
    return historyRunId === null ? <NoRun /> : <StoredRun runId={historyRunId} />;
  }
  return <RunView key={run.runId} run={run} readOnly={historyRunId !== null} />;
}

/** A run from History this window did not follow: shown from its stored record. */
function StoredRun({ runId }: { runId: string }) {
  const history = useHistoryBackend();
  const go = useNav((state) => state.go);
  const [detail] = useResource(`run:${runId}`, () => history.getRun(runId));
  const run = useMemo(
    () =>
      detail.data === undefined || detail.data === null ? null : runStateFromDetail(detail.data),
    [detail.data],
  );
  if (run !== null) {
    return <RunView run={run} readOnly />;
  }
  return (
    <div className="grid min-h-[70vh] place-items-center px-6 py-14">
      <div className="max-w-[420px] text-center">
        <h1 className="text-title font-semibold tracking-[-0.01em]">Run {runLabel(runId)}</h1>
        <p className="mt-2 text-text-2" role={detail.status === 'error' ? 'alert' : undefined}>
          {detail.status === 'loading'
            ? 'Loading the stored run…'
            : detail.status === 'error'
              ? detail.message
              : 'This run is no longer stored.'}
        </p>
        <Button
          variant="secondary"
          className="mt-6"
          icon={<BackIcon />}
          onClick={() => {
            go('history');
          }}
        >
          History
        </Button>
      </div>
    </div>
  );
}

function NoRun() {
  const go = useNav((state) => state.go);
  return (
    <div className="grid min-h-[70vh] place-items-center px-6 py-14">
      <div className="max-w-[420px] text-center">
        <h1 className="text-title font-semibold tracking-[-0.01em]">No run yet</h1>
        <p className="mt-2 text-text-2">
          Pick a project or attach to a running app on the Dashboard, then run Verdict. The run
          shows up here while it happens.
        </p>
        <Button
          variant="primary"
          className="mt-6"
          icon={<BackIcon />}
          onClick={() => {
            go('dashboard');
          }}
        >
          Go to Dashboard
        </Button>
      </div>
    </div>
  );
}

const OUTCOME: Record<
  Exclude<RunState['status'], 'running'>,
  { status: DisplayStatus; label: string }
> = {
  completed: { status: 'passed', label: 'Completed' },
  cancelled: { status: 'skipped', label: 'Cancelled' },
  failed: { status: 'failed', label: 'Failed' },
};

function RunView({ run, readOnly }: { run: RunState; readOnly: boolean }) {
  const backend = useBackend();
  const history = useHistoryBackend();
  const openTest = useNav((state) => state.openTest);
  // Stored results and findings: refreshed as the run reports results, findings and its end.
  const finished = run.tests.filter((row) => row.state !== 'running').length;
  const version = `${run.runId}:${run.status}:${String(finished)}:${String(run.findings.length)}`;
  const [stored] = useResource(`run:${version}`, () => history.getRun(run.runId));
  const [storedFindings] = useResource(`findings:${version}`, () =>
    history.listFindings(run.runId),
  );
  const results = useMemo(() => resultsByTestId(stored.data ?? null), [stored.data]);
  const findings = useMemo(
    () => findingRows(run.findings, storedFindings.data),
    [run.findings, storedFindings.data],
  );
  const open = (resultId: string) => {
    openTest({ runId: run.runId, resultId, from: 'run' });
  };
  const roles = useProviders((state) => state.roles);
  const go = useNav((state) => state.go);
  const live = run.status === 'running';
  const now = useNow(live);
  const elapsed = elapsedMs(run, now);
  const mode = modeInfo(run.mode);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  // Runs whose "model unreachable" question was answered in this view.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const fallback = readOnly || answered.has(run.runId) ? null : llmFallbackMessage(run);
  const markAnswered = () => {
    setAnswered((prev) => new Set(prev).add(run.runId));
  };

  const cancel = async () => {
    setCancelling(true);
    setCancelError(null);
    try {
      await backend.cancelRun(run.runId);
    } catch (error) {
      setCancelError(errorMessage(error));
      setCancelling(false);
    }
  };

  // The engine waits for this answer before the run goes on without a model or stops.
  const answerFallback = async (proceed: boolean) => {
    markAnswered();
    if (!proceed) {
      setCancelling(true);
    }
    setCancelError(null);
    try {
      await answerLlmFallback(backend, run.runId, proceed);
    } catch (error) {
      setCancelError(errorMessage(error));
      setCancelling(false);
    }
  };

  // The run's own roles once the engine reported them; the current settings before that.
  const llm = run.llm;
  const runRoles = llm?.roles ?? [];
  const models =
    llm === null
      ? { planner: roles.planner !== null, analyzer: roles.analyzer !== null }
      : {
          planner: runRoles.some((usage) => usage.role === 'planner'),
          analyzer: runRoles.some((usage) => usage.role === 'analyzer'),
        };
  const calls = llmCallsUsed(llm);
  const attach = run.target.kind === 'attach';
  const reason = endReason(run);
  // A run used a model when its Plan phase ran (SPEC §4.7); skipped means smoke tests only.
  const planStatus = run.phases.planning?.status;
  const planned = planStatus === 'active' || planStatus === 'done';
  const meta = [
    `Started ${wallTime(run.startedAt)}`,
    projectNameOf(run.target),
    planned ? 'model-planned' : 'no model',
  ];
  const outcome =
    run.status === 'running'
      ? undefined
      : run.partial && run.status === 'completed'
        ? { status: 'flaky' as const, label: 'Partial' }
        : OUTCOME[run.status];

  return (
    <div className="flex min-h-full flex-col px-6 pt-6 pb-6" data-testid="run-view">
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-title font-semibold tracking-[-0.01em]">
              Run {runLabel(run.runId)}
            </h1>
            <Tag>{mode.label}</Tag>
            <Tag>{attach ? 'Attach' : 'Managed launch'}</Tag>
            {readOnly ? <Tag>Read-only</Tag> : null}
            {llm?.cloudModel === true ? (
              <LocalityBadge locality="cloud" testId="run-cloud-badge" />
            ) : null}
          </div>
          <p className="mt-1.5 text-small text-text-3">{meta.join(' · ')}</p>
          {runRoles.length === 0 ? null : (
            <ul aria-label="Model roles" className="mt-2 flex flex-wrap gap-2">
              {runRoles.map((usage) => (
                <li key={usage.role}>
                  <LocalityBadge
                    locality={usage.cloud ? 'cloud' : usage.locality}
                    detail={`${ROLE_INFO[usage.role].label} · ${usage.model}`}
                    testId={`run-role-${usage.role}`}
                  />
                </li>
              ))}
            </ul>
          )}
          {reason === undefined || run.status === 'cancelled' ? null : (
            <p className="mt-1 text-small text-warn">Ended early: {reason}</p>
          )}
        </div>
        <div className="flex items-center gap-6">
          <div className="text-right">
            <p
              className="font-mono tabular-nums"
              aria-label={`Elapsed ${clock(elapsed)} of ${clock(mode.totalMs)}`}
            >
              <span className="text-[22px] leading-7 font-medium text-text">{clock(elapsed)}</span>
              <span className="text-[15px] text-text-3"> / {clock(mode.totalMs)}</span>
            </p>
            <p className="text-small text-text-3">
              {live ? `elapsed of ${mode.label} budget` : `run time of ${mode.label} budget`}
            </p>
          </div>
          {live ? (
            <Button
              variant="danger"
              icon={<StopIcon />}
              busy={cancelling}
              onClick={() => {
                void cancel();
              }}
              data-testid="cancel-run"
            >
              Cancel run
            </Button>
          ) : (
            <div className="flex items-center gap-3">
              {outcome === undefined ? null : (
                <StatusChip status={outcome.status}>{outcome.label}</StatusChip>
              )}
              {readOnly ? (
                <Button
                  variant="secondary"
                  icon={<BackIcon />}
                  onClick={() => {
                    go('history');
                  }}
                >
                  History
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  icon={<PlayIcon />}
                  onClick={() => {
                    go('dashboard');
                  }}
                >
                  New run
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
      {cancelError === null ? null : (
        <p role="alert" className="mt-2 text-right text-small text-failed">
          {cancelError}
        </p>
      )}

      <div className="mt-6">
        <PhaseBar run={run} elapsed={elapsed} models={models} />
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-line pb-5">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-small text-text-2">Services</span>
          {run.services.length === 0 ? (
            <span className="text-small text-text-3">
              {attach ? 'Attached app: nothing started by Verdict' : 'Not started yet'}
            </span>
          ) : (
            <ul aria-label="Services" className="flex flex-wrap gap-2">
              {run.services.map((service) => (
                <ServiceChip key={service.name} service={service} />
              ))}
            </ul>
          )}
        </div>
        <p className="text-small text-text-2 tabular-nums">
          {String(run.pages.length)} {run.pages.length === 1 ? 'page' : 'pages'} crawled ·{' '}
          {planned ? 'smoke and generated tests' : 'smoke tests only'}
          {llm === null || llm.status === 'disabled' ? null : (
            <span data-testid="run-llm-calls">
              {' '}
              · {String(calls)} model {calls === 1 ? 'call' : 'calls'} used
              {llm.analysisSlots === undefined
                ? ''
                : ` · ${String(llm.analysisSlots)} analysis ${llm.analysisSlots === 1 ? 'slot' : 'slots'} left`}
            </span>
          )}
        </p>
      </div>

      <div className="mt-5 grid items-start gap-4 lg:grid-cols-[minmax(280px,5fr)_7fr] xl:grid-cols-[minmax(300px,400px)_minmax(0,1fr)_320px]">
        <LiveLog
          rows={run.logs}
          live={live}
          className="h-[560px] xl:h-[max(480px,calc(100vh-330px))]"
        />
        <TestTable
          tests={run.tests}
          live={live}
          stored={results}
          onOpen={open}
          className="h-[560px] xl:h-[max(480px,calc(100vh-330px))]"
        />
        <HealthPanel run={run} className="lg:col-span-2 xl:col-span-1" />
      </div>
      {findings.length === 0 ? null : (
        <FindingList rows={findings} onOpen={open} className="mt-4" />
      )}
      <LlmFallbackDialog
        message={fallback}
        stopping={cancelling}
        onContinue={() => {
          void answerFallback(true);
        }}
        onStop={() => {
          void answerFallback(false);
        }}
      />
    </div>
  );
}
