import { useEffect, useMemo, useRef, useState } from 'react';
import { answerLlmFallback, answerProbeQuestion, errorMessage, useBackend } from '../app/backend';
import { useHistoryBackend } from '../app/history';
import { useNav } from '../app/nav';
import { AdaptiveRoundsPanel } from '../components/AdaptiveRoundsPanel';
import { Button } from '../components/Button';
import { FindingList, findingRows } from '../components/FindingList';
import { HealthPanel } from '../components/HealthPanel';
import { BackIcon, PlayIcon, ShareIcon, StopIcon } from '../components/icons';
import { LiveLog } from '../components/LiveLog';
import { LlmFallbackDialog } from '../components/LlmFallbackDialog';
import { OpenApiApprovalDialog } from '../components/OpenApiApprovalDialog';
import { PhaseBar } from '../components/PhaseBar';
import { ProbeAuthorisationDialog } from '../components/ProbeAuthorisationDialog';
import { ProbeResultCards } from '../components/ProbeResultCards';
import { ProbeSummaryCard } from '../components/ProbeSummaryCard';
import { ServiceChip, StatusChip, Tag } from '../components/primitives';
import { LocalityBadge } from '../components/ProviderBadges';
import { type RunTabItem, RunSectionTabs } from '../components/RunSectionTabs';
import { ScoreRing } from '../components/ScoreRing';
import { SecuritySection } from '../components/SecuritySection';
import { useAuditConsent } from '../engine/audit-store';
import { TestTable } from '../components/TestTable';
import {
  type RunState,
  elapsedMs,
  endReason,
  llmCallsUsed,
  llmFallbackMessage,
  openapiDocumentFor,
  type ProbeRequestEntry,
  openapiOf,
  probesOf,
  projectNameOf,
} from '../engine/run-state';
import { useProviders } from '../engine/providers-store';
import { useRunStore } from '../engine/run-store';
import { clock, runLabel, scoreText, wallTime } from '../ui/format';
import { resultsByTestId, runStateFromDetail } from '../ui/history-view';
import { modeInfo } from '../ui/modes';
import {
  type AnswerOutcome,
  type OpenApiAnswerState,
  answerError,
  beginAnswer,
  initialAnswerState,
  openRequest,
  settleAnswer,
} from '../ui/openapi-answer';
import {
  type ProbeAnswerState,
  beginProbeAnswer,
  decidedResults,
  originKey,
  initialProbeAnswers,
  openProbeRequest,
  probeKey,
  probeQuestionShown,
  settleProbeAnswer,
} from '../ui/probe-answer';
import { PROBE_ANSWER_GRACE_MS, originTag, probeCardView, requestTiming } from '../ui/probes';
import { ROLE_INFO } from '../ui/providers';
import { isSecurityFinding, securityRows } from '../ui/security';
import type { DisplayStatus } from '../ui/status-style';
import { shareStore } from '../ui/share';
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
  // A run this window followed knows its own project folder; the consent goes to exactly it.
  const projectFolder = run.target.kind === 'managed' ? run.target.projectPath : undefined;
  return (
    <RunView
      key={run.runId}
      run={run}
      readOnly={historyRunId !== null}
      projectFolder={projectFolder}
      runFolder={run.target.projectPath}
    />
  );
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
    // The stored record names the project but not its folder (the contract carries no local
    // paths), and a name can match several checkouts: no consent action is offered here.
    return <RunView run={run} readOnly projectFolder={undefined} runFolder={undefined} />;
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

function originOf(value: string): string {
  return URL.canParse(value) ? new URL(value).origin : value;
}

/** `api · reused`: the service an origin belongs to, for the approval dialog. */
function serviceTagFor(run: RunState, origin: string): string {
  const attach = run.target.kind === 'attach';
  const service = run.services.find(
    (entry) => entry.url !== undefined && originOf(entry.url) === origin,
  );
  if (service === undefined) {
    return attach ? 'attached app' : 'service';
  }
  return `${service.name} · ${attach && service.status === 'up' ? 'attached' : service.status}`;
}

/** "Visual check · 3 kept pages compared · 1 new baseline · 1 changed", once the run reported it. */
function checksLine(run: RunState): string | null {
  const parts: string[] = [];
  const visual = run.summary?.visual;
  if (visual !== undefined) {
    parts.push(
      `Visual check · ${String(visual.checked)} kept ${visual.checked === 1 ? 'page' : 'pages'} compared · ${String(visual.baselinesCreated)} new ${visual.baselinesCreated === 1 ? 'baseline' : 'baselines'} · ${String(visual.changed)} changed`,
    );
  }
  const openapi = run.summary?.openapi;
  if (openapi !== undefined) {
    parts.push(
      `OpenAPI · ${String(openapi.documents)} ${openapi.documents === 1 ? 'document' : 'documents'} · ${String(openapi.specs)} API ${openapi.specs === 1 ? 'test' : 'tests'}`,
    );
  }
  return parts.length === 0 ? null : parts.join('   ·   ');
}

const OUTCOME: Record<
  Exclude<RunState['status'], 'running'>,
  { status: DisplayStatus; label: string }
> = {
  completed: { status: 'passed', label: 'Completed' },
  cancelled: { status: 'skipped', label: 'Cancelled' },
  failed: { status: 'failed', label: 'Failed' },
};

function RunView({
  run,
  readOnly,
  projectFolder,
  runFolder,
}: {
  run: RunState;
  readOnly: boolean;
  /** The run's own project folder, when it is identified; the consent action needs it. */
  projectFolder: string | undefined;
  /**
   * The folder a run this window followed belonged to (managed or attach); undefined for a run
   * read back from the engine, whose record names no folder. Used by "Authorise on the next run".
   */
  runFolder: string | undefined;
}) {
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
  const readyFindings = storedFindings.status === 'ready' ? storedFindings.data : undefined;
  // Security findings have their own section once the run has finished; live, they list here.
  const securityIds = useMemo(
    () =>
      new Set(
        [...run.findings, ...(storedFindings.data ?? [])]
          .filter(isSecurityFinding)
          .map((finding) => finding.id),
      ),
    [run.findings, storedFindings.data],
  );
  const findings = useMemo(
    () =>
      findingRows(run.findings, storedFindings.data).filter(
        (row) => run.status === 'running' || !securityIds.has(row.id),
      ),
    [run.findings, storedFindings.data, securityIds, run.status],
  );
  const open = (resultId: string) => {
    openTest({ runId: run.runId, resultId, from: 'run' });
  };
  const openFinding = (findingId: string) => {
    openTest({ runId: run.runId, resultId: null, findingId, from: 'run' });
  };
  const roles = useProviders((state) => state.roles);
  const go = useNav((state) => state.go);
  const tab = useNav((state) => state.runTab);
  const setTab = useNav((state) => state.setRunTab);
  const live = run.status === 'running';

  // The dependency-audit consent targets the run's own folder only, never a folder looked up by
  // project name; without one the consent action is omitted.
  const projectPath = projectFolder;
  const auditVersion = useAuditConsent((state) => state.version);
  const askConsent = useAuditConsent((state) => state.ask);
  const markAsked = useAuditConsent((state) => state.markAsked);
  const [auditStatus] = useResource(
    !live && tab === 'security' && projectPath !== undefined
      ? `audit:${projectPath}:${String(auditVersion)}`
      : null,
    () => backend.auditStatus(projectPath ?? ''),
  );
  const askAudit =
    projectPath === undefined || run.target.kind === 'attach'
      ? undefined
      : () => {
          void askConsent(backend, projectPath, projectNameOf(run.target));
        };
  // A run of this window whose audit was skipped because the registry changed asks again once
  // (non-blocking: the run has carried on without the audit).
  const registryChanged = run.summary?.scanner?.audit.reason === 'registry_changed';
  useEffect(() => {
    if (!readOnly && registryChanged && projectPath !== undefined && markAsked(run.runId)) {
      void askConsent(backend, projectPath, projectNameOf(run.target));
    }
  }, [
    readOnly,
    registryChanged,
    projectPath,
    markAsked,
    askConsent,
    backend,
    run.runId,
    run.target,
  ]);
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

  // OpenAPI approval requests (SPEC §9.4): the run waits for each origin's answer while its
  // browser tests keep running. One answer is in flight at a time (the ref guards against a
  // second press before React re-renders); an origin is closed only once the engine accepted.
  const [answers, setAnswers] = useState<OpenApiAnswerState>(initialAnswerState);
  const answersRef = useRef<OpenApiAnswerState>(initialAnswerState);
  const updateAnswers = (next: OpenApiAnswerState) => {
    answersRef.current = next;
    setAnswers(next);
  };
  const openapi = openapiOf(run);
  const approval = readOnly ? null : openRequest(openapi.pending, answers);
  const answerOpenApi = async (operations: string[] | null) => {
    if (approval === null) {
      return;
    }
    const { origin } = approval;
    const started = beginAnswer(
      answersRef.current,
      origin,
      operations === null ? 'skip' : 'approve',
    );
    if (started === null) {
      return;
    }
    updateAnswers(started);
    let outcome: AnswerOutcome;
    try {
      outcome = { accepted: await backend.answerOpenApiApproval(run.runId, origin, operations) };
    } catch (error) {
      outcome = { error: errorMessage(error) };
    }
    updateAnswers(settleAnswer(answersRef.current, origin, outcome));
  };

  // Probe authorisation requests (SPEC §4.6): asked while tests run, withdrawn when PROBING
  // starts without an answer. How each ended is kept with the run in the store; the answer in
  // flight is bound to run id and origin. A refused answer stays on screen as "no longer
  // pending" until it is closed.
  const decisions = useRunStore((state) => state.probeDecisions[run.runId]);
  const recordProbeDecision = useRunStore((state) => state.recordProbeDecision);
  const [probeAnswers, setProbeAnswers] = useState<ProbeAnswerState>(initialProbeAnswers);
  const probeAnswersRef = useRef<ProbeAnswerState>(initialProbeAnswers);
  const updateProbeAnswers = (next: ProbeAnswerState) => {
    probeAnswersRef.current = next;
    setProbeAnswers(next);
  };
  const [ended, setEnded] = useState<ProbeRequestEntry | null>(null);
  const nowRunMs = Math.max(run.lastEventMs, now - run.startedAt);
  const requests = probesOf(run).requests;
  const pendingEntry = readOnly || !live ? null : openProbeRequest(requests, decisions);
  // RunView is keyed by run id, so a refused answer shown here belongs to this run.
  const endedEntry = ended;
  const probeEntry = endedEntry ?? pendingEntry;
  const probeRequestKey =
    probeEntry === null ? null : probeKey(run.runId, probeEntry.request.origin);
  const probeTiming =
    probeEntry === null || endedEntry !== null ? null : requestTiming(run, probeEntry, nowRunMs);
  const probeWithdrawn = probeTiming?.kind === 'withdrawn';
  const answerProbe = async (authorise: boolean) => {
    if (probeEntry === null || probeRequestKey === null || probeWithdrawn || endedEntry !== null) {
      return;
    }
    const entry = probeEntry;
    const key = probeRequestKey;
    const started = beginProbeAnswer(
      probeAnswersRef.current,
      key,
      authorise ? 'authorise' : 'decline',
      decisions?.[originKey(entry.request.origin)] !== undefined,
    );
    if (started === null) {
      return;
    }
    updateProbeAnswers(started);
    try {
      const accepted = await answerProbeQuestion(
        backend,
        run.runId,
        entry.request.origin,
        authorise,
      );
      if (!accepted) {
        setEnded(entry);
      }
      updateProbeAnswers(settleProbeAnswer(probeAnswersRef.current, key, { done: true }));
    } catch (error) {
      updateProbeAnswers(
        settleProbeAnswer(probeAnswersRef.current, key, { error: errorMessage(error) }),
      );
    }
  };
  const closeProbe = () => {
    if (endedEntry !== null) {
      setEnded(null);
    } else if (probeEntry !== null && probeWithdrawn) {
      recordProbeDecision(run.runId, probeEntry.request.origin, 'withdrawn');
    }
  };
  const probeResults = decidedResults(requests, decisions);
  const liveProbeView =
    live && run.mode === 'deep' && run.phases.probing !== undefined
      ? probeCardView(run, nowRunMs, securityRows(run.findings, undefined, run.score))
      : null;
  // One question at a time: the OpenAPI approval and the model fallback come first.
  const probeDialogOpen = probeQuestionShown(probeEntry, { approval, fallback });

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
  const adaptiveMode = mode.adaptiveRounds > 0;
  const checks = checksLine(run);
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

  // Live findings are known as they arrive; a finished run's count waits for the stored list.
  const securityCount = live || storedFindings.status === 'ready' ? securityIds.size : undefined;
  const tabs: RunTabItem[] = [
    { key: 'overview', label: 'Overview' },
    { key: 'tests', label: 'Tests', count: run.tests.length },
    { key: 'findings', label: 'Findings', count: findings.length },
    { key: 'security', label: 'Security', count: securityCount },
    { key: 'log', label: 'Log' },
  ];
  const security = run.score?.security ?? null;

  const overview = (
    <div className={live ? 'contents' : 'flex flex-col'}>
      <div className={live ? 'mt-6' : undefined}>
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
        {adaptiveMode ? (
          <p className="text-small text-text-2 tabular-nums" data-testid="run-caps">
            {String(run.pages.length)} {run.pages.length === 1 ? 'page' : 'pages'} crawled ·{' '}
            {String(run.tests.length)} of {String(mode.maxTests)} tests
            <span data-testid="run-llm-calls">
              {' '}
              · {String(calls)} of {String(mode.llmCalls)} model calls
            </span>
          </p>
        ) : (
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
        )}
      </div>
      {checks === null ? null : (
        <p className="mt-3 text-small text-text-2 tabular-nums" data-testid="run-checks">
          {checks}
        </p>
      )}
      {probeResults.length === 0 ? null : <ProbeResultCards results={probeResults} />}
      {liveProbeView === null ? null : (
        <div className="mt-5">
          <ProbeSummaryCard view={liveProbeView} projectFolder={runFolder} />
        </div>
      )}

      {adaptiveMode ? (
        <>
          <div className="mt-5 grid items-stretch gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
            <AdaptiveRoundsPanel run={run} elapsed={elapsed} className="h-[440px]" />
            <LiveLog rows={run.logs} live={live} className="h-[440px]" />
          </div>
          <div className="mt-4 grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
            <TestTable
              tests={run.tests}
              live={live}
              stored={results}
              onOpen={open}
              className="h-[560px]"
            />
            <HealthPanel run={run} now={now} stored={readyFindings} />
          </div>
        </>
      ) : (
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
          <HealthPanel
            run={run}
            now={now}
            stored={readyFindings}
            className="lg:col-span-2 xl:col-span-1"
          />
        </div>
      )}
      {findings.length === 0 ? null : (
        <FindingList rows={findings} onOpen={open} onOpenFinding={openFinding} className="mt-4" />
      )}
    </div>
  );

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
              <div className="mr-2 flex items-center gap-3" data-testid="run-health">
                <ScoreRing score={run.score?.overall ?? null} size={40} />
                <div className="leading-5">
                  <p className="font-semibold text-text tabular-nums">
                    Health {scoreText(run.score?.overall ?? null)}
                  </p>
                  <p className="text-small text-text-3">
                    {run.partial ? 'partial' : 'final'} · security {scoreText(security)}
                  </p>
                </div>
              </div>
              {outcome === undefined ? null : (
                <StatusChip status={outcome.status}>{outcome.label}</StatusChip>
              )}
              <Button
                variant="secondary"
                icon={<ShareIcon />}
                aria-haspopup="dialog"
                onClick={() => {
                  shareStore()
                    .getState()
                    .openFor({
                      runId: run.runId,
                      runLabel: runLabel(run.runId),
                      projectName: projectNameOf(run.target),
                    });
                }}
                data-testid="share-report"
              >
                Share report
              </Button>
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

      {live ? (
        overview
      ) : (
        <div className="mt-6">
          <RunSectionTabs items={tabs} active={tab} onChange={setTab}>
            {tab === 'overview' ? (
              overview
            ) : tab === 'tests' ? (
              <TestTable
                tests={run.tests}
                live={live}
                stored={results}
                onOpen={open}
                className="h-[max(480px,calc(100vh-300px))]"
              />
            ) : tab === 'findings' ? (
              <FindingList rows={findings} onOpen={open} onOpenFinding={openFinding} />
            ) : tab === 'security' ? (
              <SecuritySection
                run={run}
                stored={storedFindings.status === 'ready' ? storedFindings.data : undefined}
                load={
                  storedFindings.status === 'error'
                    ? { status: 'error', message: storedFindings.message }
                    : { status: storedFindings.status }
                }
                auditStatus={auditStatus.data}
                onConsent={askAudit}
                projectFolder={runFolder}
              />
            ) : (
              <LiveLog rows={run.logs} live={live} className="h-[max(480px,calc(100vh-300px))]" />
            )}
          </RunSectionTabs>
        </div>
      )}
      <OpenApiApprovalDialog
        request={approval}
        document={
          approval === null ? undefined : openapiDocumentFor(openapi, originOf(approval.origin))
        }
        serviceTag={approval === null ? '' : serviceTagFor(run, originOf(approval.origin))}
        projectName={projectNameOf(run.target)}
        busy={
          approval !== null && answers.busy?.origin === approval.origin ? answers.busy.kind : null
        }
        error={approval === null ? null : answerError(answers, approval.origin)}
        onApprove={(operations) => {
          void answerOpenApi(operations);
        }}
        onSkip={() => {
          void answerOpenApi(null);
        }}
      />
      <ProbeAuthorisationDialog
        open={probeDialogOpen}
        identity={probeRequestKey ?? undefined}
        variant="in_run"
        request={probeEntry?.request ?? null}
        serviceTag={
          probeEntry === null ? undefined : (originTag(run, probeEntry.request.origin) ?? undefined)
        }
        runLabel={runLabel(run.runId)}
        countdown={
          probeTiming?.kind === 'open' &&
          probeTiming.deadlineMs !== null &&
          probeEntry?.request.answerByMs !== undefined
            ? {
                remainingMs: probeTiming.deadlineMs - nowRunMs,
                totalMs: probeEntry.request.answerByMs + PROBE_ANSWER_GRACE_MS,
              }
            : null
        }
        withdrawn={probeWithdrawn}
        notPending={endedEntry !== null}
        busy={
          probeAnswers.busy !== null && probeAnswers.busy.key === probeRequestKey
            ? probeAnswers.busy.kind
            : null
        }
        error={
          probeAnswers.error !== null && probeAnswers.error.key === probeRequestKey
            ? probeAnswers.error.message
            : null
        }
        onAuthorise={() => {
          void answerProbe(true);
        }}
        onDecline={() => {
          void answerProbe(false);
        }}
        onClose={closeProbe}
      />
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
