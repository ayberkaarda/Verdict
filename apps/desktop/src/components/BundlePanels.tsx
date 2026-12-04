import { type ComponentType, type SVGProps, useMemo, useState } from 'react';
import type {
  BundleFinding,
  BundleLocations,
  EvidenceIndexEntry,
  EvidenceKind,
  EvidenceReadResult,
} from '../engine/history-types';
import {
  evidenceKindLabel,
  evidenceLabel,
  locationText,
  observationIsLog,
  observationKind,
  observationLocations,
} from '../ui/bundle-view';
import { PATCH_NOTE, confidenceText } from '../ui/findings';
import { parseUnifiedDiff } from '../ui/patch-view';
import type { Resource } from '../ui/use-resource';
import { Button } from './Button';
import { DiffView } from './DiffView';
import { EvidenceViewer } from './EvidenceViewer';
import { PatchStatusBadge, SeverityLabel, SourceBadge } from './FindingBadges';
import {
  CodeIcon,
  CopyIcon,
  GlobeIcon,
  ImageIcon,
  TerminalIcon,
  TreeIcon,
  WarningIcon,
} from './icons';

const KIND_ICON: Record<EvidenceKind, ComponentType<SVGProps<SVGSVGElement>>> = {
  screenshot: ImageIcon,
  aria_snapshot: TreeIcon,
  console: TerminalIcon,
  page_error: WarningIcon,
  http_response: GlobeIcon,
  transport_failure: GlobeIcon,
  stderr: TerminalIcon,
  stack: CodeIcon,
  visual_diff: ImageIcon,
};

const CHIP =
  'inline-flex h-7 max-w-full items-center gap-1.5 rounded-control border px-2 font-mono text-mono';

/** An evidence chip: opens the item in the Evidence tab when the bundle can read it. */
function EvidenceChip({
  id,
  entry,
  onOpen,
}: {
  id: string;
  entry: EvidenceIndexEntry | undefined;
  onOpen: (id: string) => void;
}) {
  if (!entry?.available) {
    return (
      <span
        title="Cited by the analysis; not stored as readable evidence"
        className={`${CHIP} border-dashed border-line-2 text-text-3`}
      >
        {id}
      </span>
    );
  }
  const Icon = KIND_ICON[entry.kind];
  return (
    <button
      type="button"
      onClick={() => {
        onOpen(entry.id);
      }}
      title={`Open ${evidenceKindLabel(entry.kind)} evidence`}
      className={`evidence-chip ${CHIP} border-line-2 text-text-2`}
    >
      <Icon aria-hidden className="size-3.5 shrink-0 text-text-3" />
      <span className="truncate">{evidenceLabel(entry)}</span>
    </button>
  );
}

function EmptyNote({ children }: { children: string }) {
  return <p className="px-8 py-10 text-text-3">{children}</p>;
}

/** Observations: numbered facts with their kind, each tied to evidence chips and locations. */
export function ObservationsPanel({
  finding,
  locations,
  evidence,
  onOpenEvidence,
}: {
  finding: BundleFinding | undefined;
  locations: BundleLocations;
  evidence: ReadonlyMap<string, EvidenceIndexEntry>;
  onOpenEvidence: (id: string) => void;
}) {
  if (finding === undefined || finding.observations.length === 0) {
    return <EmptyNote>No observations were recorded for this result.</EmptyNote>;
  }
  return (
    <ol className="max-w-[1260px] px-8 py-4" data-testid="observations">
      {finding.observations.map((observation, index) => {
        const mapped = observationLocations(observation, locations);
        const log = observationIsLog(observation, evidence);
        return (
          <li
            key={`${String(index)}:${observation.text.slice(0, 24)}`}
            className="grid grid-cols-[52px_minmax(0,1fr)] border-b border-line py-5 last:border-b-0"
          >
            <span className="pt-px font-mono text-[13px] leading-5 text-text-2">
              O{String(index + 1)}
            </span>
            <div className="min-w-0">
              <p className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
                {observationKind(observation, evidence)}
              </p>
              <p
                className={`mt-2 break-words text-text ${log ? 'font-mono text-[13px] leading-6' : 'text-[15px] leading-6'}`}
              >
                {observation.text}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {observation.evidenceIds.map((id) => (
                  <EvidenceChip key={id} id={id} entry={evidence.get(id)} onOpen={onOpenEvidence} />
                ))}
                {mapped.map((location) => (
                  <span
                    key={locationText(location)}
                    title={
                      location.source === null
                        ? 'Mapped source location'
                        : `Mapped from the ${location.source} stack`
                    }
                    className={`${CHIP} border-line-2 text-text-2`}
                  >
                    <CodeIcon aria-hidden className="size-3.5 shrink-0 text-text-3" />
                    <span className="truncate">{locationText(location)}</span>
                  </span>
                ))}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function ConfidenceMeter({ value }: { value: number }) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-small text-text-3">Confidence</span>
      <span aria-hidden className="h-1.5 w-32 overflow-hidden rounded-full bg-bg-3">
        <span
          className="bar-fill block h-full rounded-full bg-accent"
          style={{ transform: `scaleX(${String(value)})` }}
        />
      </span>
      <span className="font-semibold text-text tabular-nums">{confidenceText(value)}</span>
    </div>
  );
}

/** Hypothesis: the root-cause claim, kept apart from the facts, with confidence and the critic. */
export function HypothesisPanel({
  finding,
  locations,
}: {
  finding: BundleFinding | undefined;
  locations: BundleLocations;
}) {
  if (finding === undefined) {
    return <EmptyNote>No diagnosis for this result.</EmptyNote>;
  }
  const critic = finding.critic;
  const kept = finding.observations.length;
  return (
    <div className="grid max-w-[1260px] gap-8 px-8 py-7 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-3">
          <SeverityLabel severity={finding.severity} />
          <SourceBadge source={finding.source} />
          <span className="text-small text-text-3">{finding.category}</span>
        </div>
        <h3 className="mt-2 text-heading font-semibold text-text">{finding.title}</h3>
        <p className="mt-3 max-w-[760px] text-[15px] leading-6 text-text">
          {finding.hypothesis === '' ? 'The analysis gave no hypothesis.' : finding.hypothesis}
        </p>
        <p className="mt-3 text-small text-text-3">
          Based on {String(kept)} {kept === 1 ? 'observation' : 'observations'} tied to evidence.
        </p>
        <div className="mt-6">
          <p className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
            Location
          </p>
          {locations.status === 'mapped' ? (
            <ul className="mt-2 flex flex-col gap-1.5" data-testid="locations">
              {locations.items.map((item) => (
                <li key={locationText(item)} className="flex flex-wrap items-center gap-2">
                  <CodeIcon aria-hidden className="size-3.5 text-text-3" />
                  <span className="font-mono text-mono text-text">{locationText(item)}</span>
                  {item.source === null ? null : (
                    <span className="text-small text-text-3">from the {item.source} stack</span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-text-2" data-testid="locations">
              <span className="font-mono text-mono text-text">location unknown</span>
              <span className="text-text-3">
                {' '}
                · no stack trace could be tied to this failure, so no file is named.
              </span>
            </p>
          )}
        </div>
      </div>
      <aside className="h-fit rounded-card bg-bg-2 p-4" aria-label="Critic verdict">
        <ConfidenceMeter value={finding.confidence} />
        <p className="mt-4 text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
          Critic verdict
        </p>
        {critic === null ? (
          <p className="mt-2 text-small text-text-2">
            {finding.source === 'llm'
              ? 'No critic record for this finding.'
              : 'Deterministic finding: the critic checks model findings only.'}
          </p>
        ) : (
          <ul className="mt-2 flex flex-col gap-1.5 text-small text-text-2">
            <li>
              {String(kept)} {kept === 1 ? 'observation' : 'observations'} kept
              {critic.droppedObservations > 0
                ? ` · ${String(critic.droppedObservations)} dropped (no valid evidence)`
                : ''}
            </li>
            <li>
              {String(finding.files.length)} {finding.files.length === 1 ? 'file' : 'files'}{' '}
              verified
              {critic.droppedFiles > 0 ? ` · ${String(critic.droppedFiles)} dropped` : ''}
            </li>
            {critic.confidence.original !== null &&
            critic.confidence.final !== null &&
            critic.confidence.original !== critic.confidence.final ? (
              <li>
                Confidence {confidenceText(critic.confidence.original)} →{' '}
                {confidenceText(critic.confidence.final)}
              </li>
            ) : null}
            {critic.confidence.adjustments.map((note) => (
              <li key={note} className="text-text-3">
                {note}
              </li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  );
}

/** Recommendation: what to change, how to reproduce, which files are involved. */
export function RecommendationPanel({ finding }: { finding: BundleFinding | undefined }) {
  if (finding === undefined) {
    return <EmptyNote>No recommendation for this result.</EmptyNote>;
  }
  return (
    <div className="grid max-w-[1260px] gap-8 px-8 py-7 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0">
        <p className="max-w-[760px] text-[15px] leading-6 text-text">
          {finding.recommendation === '' ? 'No recommendation was given.' : finding.recommendation}
        </p>
        {finding.reproductionSteps.length === 0 ? null : (
          <>
            <p className="mt-6 text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
              Reproduce
            </p>
            <ol className="mt-2 flex list-decimal flex-col gap-1.5 pl-5 text-text-2 marker:text-text-3">
              {finding.reproductionSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </>
        )}
      </div>
      <aside className="h-fit rounded-card bg-bg-2 p-4" aria-label="Affected files">
        <p className="text-label font-semibold tracking-[0.06em] text-text-3 uppercase">
          Affected files
        </p>
        {finding.files.length === 0 ? (
          <p className="mt-2 text-small text-text-3">No verified file.</p>
        ) : (
          <ul className="mt-2 flex flex-col gap-1.5">
            {finding.files.map((file) => (
              <li key={file} className="font-mono text-mono break-all text-text">
                {file}
              </li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  );
}

/** Patch: the critic's status, the per-file result, the diff and "Copy patch". */
export function PatchPanel({ finding }: { finding: BundleFinding | undefined }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const patch = finding?.patch ?? null;
  const files = useMemo(() => (patch === null ? [] : parseUnifiedDiff(patch)), [patch]);
  if (finding === undefined) {
    return <EmptyNote>No patch for this result.</EmptyNote>;
  }
  const status = finding.patchStatus;
  const notes = new Map<string, { text: string; tone: 'passed' | 'failed' }>();
  for (const file of finding.critic?.files ?? []) {
    if (file.file !== null) {
      notes.set(file.file, {
        text:
          file.status === 'applies'
            ? `${String(file.hunks)} ${file.hunks === 1 ? 'hunk matches' : 'hunks match'}`
            : (file.reason ?? (file.status === 'rejected' ? 'Rejected' : 'Does not apply')),
        tone: file.status === 'applies' ? 'passed' : 'failed',
      });
    }
  }

  const copyPatch = async () => {
    if (patch === null) {
      return;
    }
    try {
      await navigator.clipboard.writeText(patch);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };

  return (
    <div className="max-w-[1260px] px-8 py-6" data-testid="patch-panel">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <PatchStatusBadge status={status} />
        <p className="min-w-0 flex-1 basis-[360px] text-small text-text-2">{PATCH_NOTE[status]}</p>
        {patch === null ? null : (
          <div className="flex items-center gap-3">
            <span role="status" className="text-small text-text-3">
              {copy === 'copied' ? 'Copied' : copy === 'failed' ? 'Copy failed' : ''}
            </span>
            <Button
              variant="secondary"
              size="sm"
              icon={<CopyIcon />}
              onClick={() => {
                void copyPatch();
              }}
              data-testid="copy-patch"
            >
              Copy patch
            </Button>
          </div>
        )}
      </div>
      {status === 'rejected' ? (
        <div className="mt-5 rounded-card border border-warn/35 bg-warn/6 px-4 py-3">
          <p className="font-semibold text-text">Why the patch is not shown</p>
          <p className="mt-1 text-text-2">
            {finding.critic?.patchReason ?? 'A header path did not resolve to a verified file.'}
          </p>
        </div>
      ) : null}
      {files.length === 0 ? null : (
        <div className="mt-5">
          <DiffView files={files} fileNotes={notes} />
        </div>
      )}
    </div>
  );
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) {
    return '';
  }
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Evidence: every stored item of the result; the selected one opens below the list. */
export function EvidencePanel({
  evidence,
  selected,
  onSelect,
  content,
}: {
  evidence: readonly EvidenceIndexEntry[];
  selected: string | null;
  onSelect: (id: string) => void;
  content: Resource<EvidenceReadResult> | null;
}) {
  if (evidence.length === 0) {
    return <EmptyNote>No evidence was stored for this result.</EmptyNote>;
  }
  return (
    <div className="px-8 py-6" data-testid="evidence-panel">
      <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {evidence.map((entry) => {
          const Icon = KIND_ICON[entry.kind];
          const active = entry.id === selected;
          return (
            <li key={entry.id}>
              <button
                type="button"
                aria-pressed={active}
                disabled={!entry.available}
                onClick={() => {
                  onSelect(entry.id);
                }}
                className={`evidence-tile flex w-full items-center gap-3 rounded-card border px-3 py-2.5 text-left ${
                  active ? 'border-accent bg-accent/7' : 'border-line bg-bg-2'
                }`}
              >
                <Icon aria-hidden className="size-4 shrink-0 text-text-3" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-mono text-text">
                    {evidenceLabel(entry)}
                  </span>
                  <span className="block text-small text-text-3">
                    {evidenceKindLabel(entry.kind)}
                    {entry.available ? '' : ' · not available'}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-[11px] text-text-3 tabular-nums">
                  {formatBytes(entry.bytes)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {content === null ? (
        <p className="mt-4 text-small text-text-3">Choose an item to read it.</p>
      ) : (
        <div className="mt-4 overflow-hidden rounded-card border border-line">
          <EvidenceViewer key={selected ?? ''} content={content} />
        </div>
      )}
    </div>
  );
}
