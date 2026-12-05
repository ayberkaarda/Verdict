import { useMemo, useState } from 'react';
import { errorMessage } from '../app/backend';
import { useHistoryBackend } from '../app/history';
import type { TestTarget } from '../app/nav';
import { ObservationsPanel, RecommendationPanel } from '../components/BundlePanels';
import { SeverityLabel, SourceBadge } from '../components/FindingBadges';
import { BackIcon } from '../components/icons';
import { Tag } from '../components/primitives';
import { type TabItem, Tabs } from '../components/Tabs';
import {
  type ImageSlot,
  type VisualCardKind,
  VisualBaselineCard,
} from '../components/VisualBaselineCard';
import type {
  BundleFinding,
  FindingInfo,
  VisualImageKind,
  VisualImageResult,
} from '../engine/history-types';
import { useRunStore } from '../engine/run-store';
import { useVisualDecision, visualDecisions } from '../engine/visual-decisions';
import { runLabel } from '../ui/format';
import { type Resource, useResource } from '../ui/use-resource';
import {
  VISUAL_VIEWPORT,
  changeRatio,
  isSizeMismatch,
  pngSize,
  visualPagePath,
} from '../ui/visual';

type TabKey = 'observations' | 'recommendation' | 'evidence';

const NO_EVIDENCE = new Map<string, never>();

function slotOf(resource: Resource<VisualImageResult>): ImageSlot {
  if (resource.status === 'loading') return { status: 'loading' };
  if (resource.status === 'error') return { status: 'error', message: resource.message };
  const image = resource.data.image;
  return image === null
    ? { status: 'ready', src: null, size: null }
    : {
        status: 'ready',
        src: `data:image/png;base64,${image.base64}`,
        size: pngSize(image.base64),
      };
}

function asBundleFinding(finding: FindingInfo): BundleFinding {
  return { ...finding, patch: null, critic: null };
}

/**
 * A finding owned by a page rather than a test result: a visual change of a kept page
 * (SPEC §9.5). Opens on its Evidence tab, where the VisualBaselineCard shows the baseline, this
 * run's capture and the diff with Keep / Approve as new baseline.
 */
export function PageFindingDetail({
  target,
  onBack,
}: {
  target: TestTarget & { findingId: string };
  onBack: () => void;
}) {
  const history = useHistoryBackend();
  const { runId, findingId } = target;
  const live = useRunStore((state) =>
    state.current?.runId === runId ? state.current.status : undefined,
  );
  const [findings] = useResource(`findings:${runId}:${live ?? ''}`, () =>
    history.listFindings(runId),
  );
  const finding = findings.data?.find((entry) => entry.id === findingId);
  const visual = finding?.source === 'visual' || finding?.category === 'visual';
  const imageKey = (kind: VisualImageKind) =>
    visual ? `visual:${runId}:${findingId}:${kind}` : null;
  const [baseline] = useResource(imageKey('baseline'), () =>
    history.visualImage(runId, findingId, 'baseline'),
  );
  const [candidate] = useResource(imageKey('candidate'), () =>
    history.visualImage(runId, findingId, 'candidate'),
  );
  const [diff] = useResource(imageKey('diff'), () => history.visualImage(runId, findingId, 'diff'));
  const images = useMemo(
    () => ({ baseline: slotOf(baseline), candidate: slotOf(candidate), diff: slotOf(diff) }),
    [baseline, candidate, diff],
  );
  const decision = useVisualDecision(findingId) ?? null;
  const [tab, setTab] = useState<TabKey>('evidence');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const back = (
    <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-[14px] text-text-2">
      <button
        type="button"
        onClick={onBack}
        className="crumb flex items-center gap-2 rounded-control text-text-2"
        data-testid="test-back"
      >
        <BackIcon aria-hidden className="size-4" />
        {target.from === 'history' ? 'History' : `Run ${runLabel(runId)}`}
      </button>
      <span aria-hidden className="text-text-3">
        /
      </span>
      <span className="text-text-2">Visual check</span>
    </nav>
  );

  if (finding === undefined) {
    return (
      <div className="px-8 pt-6 pb-10" data-testid="page-finding">
        {back}
        <p className="mt-10 text-text-2" role={findings.status === 'error' ? 'alert' : undefined}>
          {findings.status === 'loading'
            ? 'Loading the finding…'
            : findings.status === 'error'
              ? findings.message
              : 'This finding is no longer stored.'}
        </p>
      </div>
    );
  }

  const pagePath = visualPagePath(finding);
  const mismatch = isSizeMismatch(finding);
  const kind: VisualCardKind = mismatch ? 'mismatch' : 'changed';
  const ratio = mismatch ? 1 : (changeRatio(finding) ?? 0);
  const severity = finding.severity === 'low' ? 'low' : 'medium';
  const viewport = `${String(VISUAL_VIEWPORT.width)} × ${String(VISUAL_VIEWPORT.height)}`;
  const shown = [baseline, candidate, diff].filter(
    (entry) => entry.status === 'ready' && entry.data.image !== null,
  ).length;

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await history.approveVisual(runId, findingId);
      if (outcome.ok) {
        visualDecisions.getState().decide(findingId, { kind: 'approved', at: Date.now() });
      } else {
        setError(outcome.message);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const tabs: TabItem<TabKey>[] = [
    { key: 'observations', label: 'Observations', count: finding.observations.length },
    { key: 'recommendation', label: 'Recommendation' },
    { key: 'evidence', label: 'Evidence', count: visual ? shown : undefined },
  ];

  return (
    <div className="px-8 pt-6 pb-10" data-testid="page-finding">
      {back}
      <div className="mt-4">
        <h1 className="text-[26px] leading-8 font-semibold tracking-[-0.01em]">
          {mismatch ? `Size changed on ${pagePath}` : `Visual change on ${pagePath}`}
        </h1>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <SeverityLabel severity={finding.severity} />
          <SourceBadge source={finding.source} />
          <Tag>kept page</Tag>
          <Tag mono>{viewport}</Tag>
        </div>
      </div>
      <div className="mt-6">
        <Tabs
          label="Visual finding"
          items={tabs}
          active={tab}
          onChange={setTab}
          testId="bundle-tabs"
        >
          {tab === 'observations' ? (
            <ObservationsPanel
              finding={asBundleFinding(finding)}
              locations={{ status: 'unknown' }}
              evidence={NO_EVIDENCE}
              onOpenEvidence={() => {
                setTab('evidence');
              }}
            />
          ) : tab === 'recommendation' ? (
            <RecommendationPanel finding={asBundleFinding(finding)} />
          ) : (
            <div className="px-8 py-6" data-testid="evidence-panel">
              <p className="mb-4 text-[14px] text-text-2">
                <span className="font-semibold text-text">Visual check</span>
                <span className="ml-2.5">
                  kept page {pagePath} · fixed viewport {viewport}
                </span>
              </p>
              {visual ? (
                <VisualBaselineCard
                  kind={kind}
                  pagePath={pagePath}
                  severity={severity}
                  ratio={ratio}
                  runLabel={runLabel(runId)}
                  images={images}
                  decision={decision}
                  busy={busy}
                  error={error}
                  onKeep={() => {
                    setError(null);
                    visualDecisions.getState().decide(findingId, { kind: 'kept' });
                  }}
                  onApprove={() => {
                    void approve();
                  }}
                />
              ) : (
                <p className="text-text-3">This finding has no visual evidence.</p>
              )}
            </div>
          )}
        </Tabs>
      </div>
    </div>
  );
}
