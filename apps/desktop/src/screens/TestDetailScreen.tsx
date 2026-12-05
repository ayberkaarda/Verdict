import { useId, useMemo, useState } from 'react';
import { errorMessage } from '../app/backend';
import { useHistoryBackend } from '../app/history';
import { type TestTarget, useNav } from '../app/nav';
import {
  EvidencePanel,
  HypothesisPanel,
  ObservationsPanel,
  PatchPanel,
  RecommendationPanel,
} from '../components/BundlePanels';
import { SeverityLabel, SourceBadge } from '../components/FindingBadges';
import { HealBanner, type HealBannerModel } from '../components/HealBanner';
import { BackIcon, CheckIcon, ChevronIcon, ChevronLeftIcon } from '../components/icons';
import { Panel, StatusChip, Tag } from '../components/primitives';
import { ScreenshotFrame } from '../components/ScreenshotFrame';
import { StepTimeline } from '../components/StepTimeline';
import { type TabItem, Tabs } from '../components/Tabs';
import type {
  FailureBundle,
  PendingHealInfo,
  RunDetail,
  RunResultInfo,
} from '../engine/history-types';
import { useRunStore } from '../engine/run-store';
import { Presence } from '../motion/Presence';
import {
  buildTimeline,
  formatLocator,
  readHealSteps,
  timelineSummary,
  titleGroup,
} from '../ui/bundle-view';
import { runLabel, seconds } from '../ui/format';
import { type DisplayStatus, STATUS_STYLE } from '../ui/status-style';
import { useResource } from '../ui/use-resource';
import { PageFindingDetail } from './PageFindingDetail';

type TabKey = 'observations' | 'hypothesis' | 'recommendation' | 'patch' | 'evidence';

/** TestDetail: the failure bundle of one result (SPEC §8.6) and its pending heal (SPEC §9.2). */
export function TestDetailScreen() {
  const test = useNav((state) => state.test);
  const closeTest = useNav((state) => state.closeTest);
  if (test === null) {
    return null;
  }
  if (test.resultId === null) {
    // A finding owned by a page (a visual change): no result, no failure bundle.
    return test.findingId === undefined ? null : (
      <PageFindingDetail
        key={test.findingId}
        target={{ ...test, findingId: test.findingId }}
        onBack={closeTest}
      />
    );
  }
  return <TestDetail key={test.resultId} target={{ ...test, resultId: test.resultId }} />;
}

type ResultTarget = TestTarget & { resultId: string };

function needsReview(result: RunResultInfo): boolean {
  return (
    result.status === 'failed' ||
    result.status === 'timeout' ||
    result.status === 'flaky' ||
    result.healPending
  );
}

function displayStatus(bundle: FailureBundle): { status: DisplayStatus; label: string } {
  const { status, healed } = bundle.result;
  if (status === 'passed' && healed) {
    return { status: 'healed', label: 'Passed with heal' };
  }
  return { status, label: STATUS_STYLE[status].label };
}

type Decision =
  | { state: 'idle' }
  | { state: 'busy'; action: 'approve' | 'reject' }
  | { state: 'error'; message: string }
  | { state: 'done'; action: 'approve' | 'reject'; revision: number | null };

function TestDetail({ target }: { target: ResultTarget }) {
  const history = useHistoryBackend();
  const closeTest = useNav((state) => state.closeTest);
  const openTest = useNav((state) => state.openTest);
  const liveRun = useRunStore((state) =>
    state.current?.runId === target.runId ? state.current : undefined,
  );
  const [bundle] = useResource(`bundle:${target.resultId}`, () =>
    history.getBundle(target.resultId),
  );
  const [run] = useResource(`run:${target.runId}:${liveRun?.status ?? ''}`, () =>
    history.getRun(target.runId),
  );
  const detail: RunDetail | null | undefined = run.data;
  const projectId = detail?.summary.projectId ?? null;
  const [heals] = useResource(projectId === null ? null : `heals:${projectId}`, () =>
    history.listHeals(projectId ?? ''),
  );

  const data = bundle.data;
  if (data === undefined || data === null) {
    return (
      <div className="px-8 pt-6 pb-10" data-testid="test-detail">
        <BackLink runId={target.runId} title={null} onBack={closeTest} />
        <p className="mt-10 text-text-2" role={bundle.status === 'error' ? 'alert' : undefined}>
          {bundle.status === 'loading'
            ? 'Loading the failure bundle…'
            : bundle.status === 'error'
              ? bundle.message
              : 'This result has no stored bundle.'}
        </p>
      </div>
    );
  }

  const result = detail?.results.find((entry) => entry.id === target.resultId);
  // Most important first: p0 before p1 before p2, then in the order the run reported them.
  const review = (detail?.results ?? [])
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => needsReview(entry))
    .sort(
      (a, b) =>
        (a.entry.priority ?? 'p9').localeCompare(b.entry.priority ?? 'p9') || a.index - b.index,
    )
    .map(({ entry }) => entry);
  const failures = review.filter(
    (entry) => entry.status === 'failed' || entry.status === 'timeout',
  );
  const isFailure = data.result.status === 'failed' || data.result.status === 'timeout';
  const list = isFailure ? failures : review;
  const position = list.findIndex((entry) => entry.id === target.resultId);
  const pending =
    heals.data?.find((heal) => heal.resultId === target.resultId) ??
    (result?.healPending === true ? fallbackHeal(data) : undefined);

  return (
    <Bundle
      key={data.resultId}
      bundle={data}
      result={result}
      pending={pending ?? null}
      position={
        position === -1
          ? null
          : { index: position, total: list.length, word: isFailure ? 'Failure' : 'Result' }
      }
      onStep={(offset) => {
        const next = list[position + offset];
        if (next !== undefined) {
          openTest({ ...target, resultId: next.id });
        }
      }}
      onBack={closeTest}
    />
  );
}

/** A heal the list did not return yet: its id is `<specId>:<resultId>` (contract). */
function fallbackHeal(bundle: FailureBundle): PendingHealInfo | undefined {
  const steps = readHealSteps(bundle.result.heal);
  if (steps.length === 0 || !bundle.result.healed) {
    return undefined;
  }
  return {
    healId: `${bundle.spec.specId}:${bundle.resultId}`,
    specId: bundle.spec.specId,
    slug: bundle.spec.slug,
    title: bundle.spec.title,
    baseRevisionId: bundle.spec.revisionId,
    baseRevision: bundle.spec.revision,
    currentRevisionId: bundle.spec.currentRevisionId,
    stale: false,
    runId: bundle.runId,
    resultId: bundle.resultId,
    createdAt: 0,
    steps: steps.map((step) => ({
      stepIndex: step.stepIndex,
      oldLocator: step.oldLocator,
      newLocator: step.newLocator,
      matched: step.matched,
    })),
  };
}

function bannerModel(heal: PendingHealInfo): HealBannerModel | null {
  const step = heal.steps[0];
  if (step === undefined) {
    return null;
  }
  return {
    step: step.stepIndex + 1,
    oldLocator: formatLocator(step.oldLocator),
    newLocator: formatLocator(step.newLocator),
    matched: step.matched,
    nextRevision: heal.baseRevision === null ? null : heal.baseRevision + 1,
    stale: heal.stale,
  };
}

function BackLink({
  runId,
  title,
  onBack,
}: {
  runId: string;
  title: string | null;
  onBack: () => void;
}) {
  const group = title === null ? null : titleGroup(title);
  const fromHistory = useNav((state) => state.test?.from === 'history');
  return (
    <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-[14px] text-text-2">
      <button
        type="button"
        onClick={onBack}
        className="crumb flex items-center gap-2 rounded-control text-text-2"
        data-testid="test-back"
      >
        <BackIcon aria-hidden className="size-4" />
        {fromHistory ? 'History' : `Run ${runLabel(runId)}`}
      </button>
      {fromHistory ? (
        <>
          <span aria-hidden className="text-text-3">
            /
          </span>
          <span className="text-text-2">Run {runLabel(runId)}</span>
        </>
      ) : null}
      {group === null ? null : (
        <>
          <span aria-hidden className="text-text-3">
            /
          </span>
          <span className="text-text-2">{group}</span>
        </>
      )}
    </nav>
  );
}

function Bundle({
  bundle,
  result,
  pending,
  position,
  onStep,
  onBack,
}: {
  bundle: FailureBundle;
  result: RunResultInfo | undefined;
  pending: PendingHealInfo | null;
  position: { index: number; total: number; word: string } | null;
  onStep: (offset: number) => void;
  onBack: () => void;
}) {
  const history = useHistoryBackend();
  const stepsTitleId = useId();
  const steps = useMemo(() => buildTimeline(bundle), [bundle]);
  const failing =
    steps.find((step) => step.status === 'failed') ??
    steps.find((step) => step.status === 'healed');
  const [focused, setFocused] = useState<number | null>(failing?.index ?? null);
  const [findingIndex, setFindingIndex] = useState(0);
  const finding = bundle.findings[findingIndex] ?? bundle.findings[0];
  const [tab, setTab] = useState<TabKey>(
    bundle.findings.length === 0 ? 'evidence' : 'observations',
  );
  const [evidenceId, setEvidenceId] = useState<string | null>(
    bundle.evidence.find((entry) => entry.available && entry.kind !== 'screenshot')?.id ?? null,
  );
  const [decision, setDecision] = useState<Decision>({ state: 'idle' });

  const evidenceIndex = useMemo(
    () => new Map(bundle.evidence.map((entry) => [entry.id, entry])),
    [bundle.evidence],
  );
  const screenshotId = bundle.screenshotEvidenceId;
  const [screenshot] = useResource(
    screenshotId === null ? null : `shot:${bundle.runId}:${screenshotId}`,
    () => history.readEvidence(bundle.runId, screenshotId ?? ''),
  );
  const [content] = useResource(
    evidenceId === null ? null : `evidence:${bundle.runId}:${evidenceId}`,
    () => history.readEvidence(bundle.runId, evidenceId ?? ''),
  );

  const banner = pending === null ? null : bannerModel(pending);
  const showBanner = banner !== null && decision.state !== 'done';

  const decide = async (action: 'approve' | 'reject') => {
    if (pending === null) {
      return;
    }
    setDecision({ state: 'busy', action });
    try {
      const outcome =
        action === 'approve'
          ? await history.approveHeal(pending.healId)
          : await history.rejectHeal(pending.healId);
      if (outcome.ok) {
        setDecision({ state: 'done', action, revision: outcome.revision });
      } else {
        setDecision({ state: 'error', message: outcome.message });
      }
    } catch (error) {
      setDecision({ state: 'error', message: errorMessage(error) });
    }
  };

  const status = displayStatus(bundle);
  const shot = bundle.screenshotInfo;
  const shotStep =
    bundle.failingStep?.index ??
    bundle.result.failedStepIndex ??
    (steps.length > 0 ? steps.length - 1 : null);
  const caption = [
    shotStep === null ? 'After the last step' : `After step ${String(shotStep + 1)}`,
    shot?.urlPath,
    shot === undefined ? undefined : `${String(shot.width)} × ${String(shot.height)}`,
  ]
    .filter((part): part is string => part !== undefined)
    .join(' · ');

  const tabs: TabItem<TabKey>[] = [
    { key: 'observations', label: 'Observations', count: finding?.observations.length },
    { key: 'hypothesis', label: 'Hypothesis' },
    { key: 'recommendation', label: 'Recommendation' },
    {
      key: 'patch',
      label: 'Patch',
      ok: finding?.patchStatus === 'applies' ? 'applies cleanly' : undefined,
    },
    { key: 'evidence', label: 'Evidence', count: bundle.evidence.length },
  ];

  const openEvidence = (id: string) => {
    setEvidenceId(id);
    setTab('evidence');
  };

  return (
    <div className="px-8 pt-6 pb-10" data-testid="test-detail">
      <BackLink runId={bundle.runId} title={bundle.spec.title} onBack={onBack} />

      <div className="mt-4 flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
        <div className="min-w-0">
          <h1 className="text-[26px] leading-8 font-semibold tracking-[-0.01em]">
            {bundle.spec.title}
          </h1>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <StatusChip status={status.status}>{status.label}</StatusChip>
            {result?.priority === undefined ? null : <Tag mono>{result.priority}</Tag>}
            <Tag>
              {String(bundle.result.attempts)}{' '}
              {bundle.result.attempts === 1 ? 'attempt' : 'attempts'}
            </Tag>
            {bundle.result.durationMs === null ? null : (
              <Tag mono>{seconds(bundle.result.durationMs)}</Tag>
            )}
            <Tag>
              spec rev {String(bundle.spec.revision)} · {bundle.spec.status}
            </Tag>
          </div>
        </div>
        {position === null || position.total < 2 ? null : (
          <div className="flex items-center gap-3 pt-1.5">
            <span className="text-text-2 tabular-nums">
              {position.word} {String(position.index + 1)} of {String(position.total)}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label={`Previous ${position.word.toLowerCase()}`}
              disabled={position.index === 0}
              onClick={() => {
                onStep(-1);
              }}
            >
              <ChevronLeftIcon className="size-4" />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={`Next ${position.word.toLowerCase()}`}
              disabled={position.index >= position.total - 1}
              onClick={() => {
                onStep(1);
              }}
            >
              <ChevronIcon className="size-4" />
            </button>
          </div>
        )}
      </div>

      <Presence show={showBanner} className="mt-5">
        {banner === null ? null : (
          <HealBanner
            heal={banner}
            busy={decision.state === 'busy' ? decision.action : null}
            error={decision.state === 'error' ? decision.message : null}
            onApprove={() => {
              void decide('approve');
            }}
            onReject={() => {
              void decide('reject');
            }}
          />
        )}
      </Presence>
      <Presence show={decision.state === 'done'} className="mt-5">
        {decision.state !== 'done' ? null : (
          <p
            role="status"
            className="flex items-center gap-2 rounded-panel border border-line bg-bg-1 px-5 py-3 text-text-2"
          >
            <CheckIcon aria-hidden className="size-4 text-passed" strokeWidth={2.4} />
            {decision.action === 'approve'
              ? `Approved${decision.revision === null ? '' : ` as rev ${String(decision.revision)}`}. The next run uses it; this run keeps rev ${String(bundle.spec.revision)}.`
              : `Rejected. The spec stays at rev ${String(bundle.spec.revision)}.`}
          </p>
        )}
      </Presence>

      <div className="mt-5 grid items-start gap-5 xl:grid-cols-[minmax(0,1.36fr)_minmax(0,1fr)]">
        <ScreenshotFrame
          image={screenshotId === null ? null : screenshot}
          caption={caption}
          width={shot?.width ?? 1280}
          height={shot?.height ?? 800}
          outlines={bundle.screenshotOutlines ?? []}
        />
        <Panel
          title="Steps"
          titleId={stepsTitleId}
          right={<span className="text-small text-text-3">{timelineSummary(steps)}</span>}
        >
          {steps.length === 0 ? (
            <p className="px-4 py-6 text-small text-text-3">No steps were recorded.</p>
          ) : (
            <StepTimeline steps={steps} focused={focused} onFocus={setFocused} />
          )}
        </Panel>
      </div>

      {bundle.findings.length > 1 ? (
        <div
          role="group"
          aria-label="Findings of this result"
          className="mt-6 flex flex-wrap gap-2"
        >
          {bundle.findings.map((entry, index) => (
            <button
              key={entry.id}
              type="button"
              aria-pressed={index === findingIndex}
              onClick={() => {
                setFindingIndex(index);
              }}
              className={`filter-chip flex h-8 items-center gap-2 rounded-control border px-3 text-small ${
                index === findingIndex
                  ? 'border-line-2 bg-bg-3 text-text'
                  : 'border-transparent text-text-2'
              }`}
            >
              <SeverityLabel severity={entry.severity} />
              <span className="max-w-72 truncate">{entry.title}</span>
              <SourceBadge source={entry.source} />
            </button>
          ))}
        </div>
      ) : null}

      <div className="mt-5">
        <Tabs
          label="Failure bundle"
          items={tabs}
          active={tab}
          onChange={setTab}
          testId="bundle-tabs"
          right={
            finding === undefined ? undefined : (
              <>
                <SeverityLabel severity={finding.severity} />
                <SourceBadge source={finding.source} />
              </>
            )
          }
        >
          {tab === 'observations' ? (
            <ObservationsPanel
              finding={finding}
              locations={bundle.locations}
              evidence={evidenceIndex}
              onOpenEvidence={openEvidence}
            />
          ) : tab === 'hypothesis' ? (
            <HypothesisPanel finding={finding} locations={bundle.locations} />
          ) : tab === 'recommendation' ? (
            <RecommendationPanel finding={finding} />
          ) : tab === 'patch' ? (
            <PatchPanel finding={finding} />
          ) : (
            <EvidencePanel
              evidence={bundle.evidence}
              selected={evidenceId}
              onSelect={setEvidenceId}
              content={evidenceId === null ? null : content}
            />
          )}
        </Tabs>
      </div>
      {bundle.findings.length === 0 && bundle.result.status === 'passed' ? (
        <p className="mt-3 text-small text-text-3">
          This result passed{bundle.result.healed ? ' with a heal' : ''}; it has no finding.
        </p>
      ) : null}
    </div>
  );
}
