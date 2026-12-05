import type { ReactNode } from 'react';
import type { VisualImageKind } from '../engine/history-types';
import { ViewTransition } from '../motion/ViewTransition';
import {
  type ImageSize,
  LOW_RATIO,
  MEDIUM_RATIO,
  VISUAL_VIEWPORT,
  meterPosition,
  percentText,
} from '../ui/visual';
import { Button } from './Button';
import { CheckIcon, DashIcon, ImageIcon, LockIcon, PlusIcon, WarningIcon } from './icons';

/** One image of the card: loading, shown (`src` null when the engine has none), or failed. */
export type ImageSlot =
  | { status: 'loading' }
  | { status: 'ready'; src: string | null; size: ImageSize | null }
  | { status: 'error'; message: string };

/** What the card shows: a change to decide on, or the first capture of a kept page. */
export type VisualCardKind = 'changed' | 'mismatch' | 'first';

/** The decision taken on this card in this session. */
export type VisualDecision = { kind: 'approved'; at: number } | { kind: 'kept' } | null;

export interface VisualBaselineCardProps {
  kind: VisualCardKind;
  pagePath: string;
  severity: 'low' | 'medium';
  /** Changed share of pixels, 0 to 1 (1 for a size mismatch). */
  ratio: number;
  /** `#42`: the run on screen. */
  runLabel: string;
  images: Record<VisualImageKind, ImageSlot>;
  decision: VisualDecision;
  busy: boolean;
  error: string | null;
  onKeep: () => void;
  onApprove: () => void;
}

const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

function SeverityChip({ severity }: { severity: 'low' | 'medium' }) {
  return severity === 'medium' ? (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-chip bg-flaky/14 px-2 text-small font-semibold text-flaky">
      <WarningIcon aria-hidden className="size-3.5" strokeWidth={2.2} />
      Medium
    </span>
  ) : (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-chip bg-bg-3 px-2 text-small font-semibold text-text-2">
      <DashIcon aria-hidden className="size-3.5" strokeWidth={2.2} />
      Low
    </span>
  );
}

function Chip({
  tone,
  icon,
  children,
}: {
  tone: 'passed' | 'neutral';
  icon: ReactNode;
  children: string;
}) {
  return (
    <span
      className={`inline-flex h-6 items-center gap-1.5 rounded-chip px-2 text-small font-semibold ${
        tone === 'passed' ? 'bg-passed/14 text-passed' : 'bg-bg-3 text-text-2'
      }`}
    >
      {icon}
      {children}
    </span>
  );
}

function Tile({ tone, children }: { tone: 'neutral' | 'passed'; children: ReactNode }) {
  return (
    <div
      aria-hidden
      className={`grid size-10 shrink-0 place-items-center rounded-card ${tone === 'passed' ? 'bg-passed/14 text-passed' : 'bg-bg-3 text-text-2'}`}
    >
      {children}
    </div>
  );
}

function Header({
  tile,
  title,
  chip,
  meta,
  actions,
}: {
  tile: ReactNode;
  title: string;
  chip: ReactNode;
  meta: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
      {tile}
      <div className="min-w-[260px] flex-1">
        <div className="flex flex-wrap items-center gap-2.5">
          <h3 className="text-[17px] leading-6 font-semibold text-text">{title}</h3>
          {chip}
        </div>
        <p className="mt-1 text-[13px] leading-5 text-text-2">{meta}</p>
      </div>
      {actions === undefined ? null : <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

/** The changed share beside a three-zone scale: no finding, Low, Medium (SPEC §9.5). */
export function ChangeMeter({ ratio, size }: { ratio: number; size: ImageSize }) {
  const total = size.width * size.height;
  const changed = Math.round(ratio * total);
  const position = meterPosition(ratio);
  return (
    <div
      className="flex flex-wrap items-end gap-x-10 gap-y-4"
      data-testid="change-meter"
      role="img"
      aria-label={`${percentText(ratio)} of pixels changed; a finding starts at ${percentText(LOW_RATIO)}, Medium above ${percentText(MEDIUM_RATIO)}`}
    >
      <div className="shrink-0">
        <p className="flex items-baseline gap-2">
          <span className="text-[34px] leading-[38px] font-semibold tracking-[-0.01em] text-text tabular-nums">
            {percentText(ratio)}
          </span>
          <span className="text-[14px] text-text-2">of pixels changed</span>
        </p>
        <p className="mt-1 font-mono text-mono text-text-3 tabular-nums">
          {changed.toLocaleString('en-US')} of {total.toLocaleString('en-US')} px
        </p>
      </div>
      <div aria-hidden className="min-w-[280px] flex-1 pb-0.5">
        <div className="relative h-5">
          <span
            className="absolute bottom-0 -translate-x-1/2 text-small font-semibold text-text tabular-nums"
            style={{ left: `${String(position * 100)}%` }}
          >
            {percentText(ratio)}
          </span>
        </div>
        <div className="relative mt-1 flex h-1.5 gap-px">
          <span className="h-full w-[12%] rounded-l-full bg-bg-3" />
          <span className="h-full w-[58%] bg-text-2/42" />
          <span className="h-full flex-1 rounded-r-full bg-flaky/34" />
          <span
            className="absolute -top-1.5 h-[18px] w-0.5 -translate-x-1/2 rounded-full bg-text"
            style={{ left: `${String(position * 100)}%` }}
          />
        </div>
        <div className="relative mt-2 h-4 font-mono text-[11px] text-text-3">
          <span className="absolute left-0">0</span>
          <span className="absolute left-[12%] -translate-x-1/2">1%</span>
          <span className="absolute left-[70%] -translate-x-1/2">10%</span>
          <span className="absolute right-0">20%+</span>
        </div>
        <div className="relative mt-1 h-4 text-small">
          <span className="absolute left-0 text-text-3">no finding</span>
          <span className="absolute left-[12%] pl-3 text-text-2">Low</span>
          <span className="absolute left-[70%] pl-3 text-flaky">Medium</span>
        </div>
      </div>
    </div>
  );
}

function Thumbnail({
  slot,
  caption,
  detail,
  dim = false,
}: {
  slot: ImageSlot;
  caption: string;
  detail: string;
  dim?: boolean;
}) {
  return (
    <figure className="min-w-0">
      <div
        className={`relative overflow-hidden rounded-card border border-line-2 ${dim ? 'bg-bg-2' : 'bg-bg-0'}`}
        style={{
          aspectRatio: `${String(VISUAL_VIEWPORT.width)} / ${String(VISUAL_VIEWPORT.height)}`,
        }}
      >
        {slot.status === 'ready' && slot.src !== null ? (
          <img
            src={slot.src}
            alt={`${caption} ${detail}`}
            className="size-full object-cover object-top"
            draggable={false}
          />
        ) : (
          <div className="grid size-full place-items-center px-4 text-center text-small text-text-3">
            {slot.status === 'loading'
              ? 'Loading image…'
              : slot.status === 'error'
                ? slot.message
                : 'Image not available'}
          </div>
        )}
      </div>
      <figcaption className="mt-2 text-[13px] text-text-2">
        <span className="font-semibold text-text">{caption}</span> · {detail}
      </figcaption>
    </figure>
  );
}

function sizeOf(slot: ImageSlot): ImageSize | null {
  return slot.status === 'ready' ? slot.size : null;
}

/** Two outlines drawn to scale, for captures of different sizes. */
function SizeOutlines({ baseline, candidate }: { baseline: ImageSize; candidate: ImageSize }) {
  const tallest = Math.max(baseline.height, candidate.height);
  const widest = Math.max(baseline.width, candidate.width);
  const scale = Math.min(120 / tallest, 150 / widest);
  const box = (size: ImageSize, label: string, warn: boolean) => (
    <div className="flex flex-col items-center gap-2">
      <div
        className={`rounded-[4px] border ${warn ? 'border-flaky/80 bg-flaky/8' : 'border-line-2 bg-bg-1'}`}
        style={{ width: size.width * scale, height: size.height * scale }}
      />
      <span className={`font-mono text-mono tabular-nums ${warn ? 'text-flaky' : 'text-text-2'}`}>
        {String(size.width)} × {String(size.height)}
      </span>
      <span className="text-small text-text-3">{label}</span>
    </div>
  );
  return (
    <figure className="min-w-0">
      <div
        className="flex items-end justify-center gap-8 rounded-card border border-line-2 bg-bg-0 px-4 pt-4 pb-3"
        style={{
          aspectRatio: `${String(VISUAL_VIEWPORT.width)} / ${String(VISUAL_VIEWPORT.height)}`,
        }}
        data-testid="size-outlines"
      >
        {box(baseline, 'baseline', false)}
        {box(candidate, 'this run', true)}
      </div>
      <figcaption className="mt-2 text-[13px] text-text-2">
        <span className="font-semibold text-text">Sizes</span> · not compared pixel by pixel
      </figcaption>
    </figure>
  );
}

/**
 * The visual check of one kept page (SPEC §9.5): a change with its meter, baseline, capture and
 * diff and the Keep / Approve decision; a size mismatch; or the first capture that became the
 * baseline. A decision swaps only the header (ViewTransition); the evidence stays in place.
 */
export function VisualBaselineCard(props: VisualBaselineCardProps) {
  const { kind, pagePath, severity, ratio, runLabel, images, decision, busy, error } = props;
  const viewport = `${String(VISUAL_VIEWPORT.width)} × ${String(VISUAL_VIEWPORT.height)}`;

  if (kind === 'first') {
    const size = sizeOf(images.candidate) ?? VISUAL_VIEWPORT;
    return (
      <section
        className="rounded-panel border border-line bg-bg-1 p-6"
        data-testid="visual-card"
        data-state="first"
      >
        <Header
          tile={
            <Tile tone="neutral">
              <ImageIcon className="size-5" />
            </Tile>
          }
          title={`Baseline created · ${pagePath}`}
          chip={
            <Chip
              tone="neutral"
              icon={<PlusIcon aria-hidden className="size-3.5" strokeWidth={2.2} />}
            >
              First run
            </Chip>
          }
          meta="First run of this kept page. This screenshot is now its baseline; later runs are compared with it. Nothing to approve."
        />
        <div className="mt-5 max-w-[560px]">
          <Thumbnail
            slot={images.candidate}
            caption="Baseline"
            detail={`created in run ${runLabel}`}
          />
        </div>
        <p className="mt-3 font-mono text-mono text-text-3">
          PNG · {String(size.width)} × {String(size.height)} · run {runLabel}
        </p>
      </section>
    );
  }

  const mismatch = kind === 'mismatch';
  const baselineSize = sizeOf(images.baseline);
  const candidateSize = sizeOf(images.candidate);
  const headerKey = decision === null ? 'open' : decision.kind;
  const actions = (
    <>
      <Button variant="secondary" disabled={busy} onClick={props.onKeep} data-testid="visual-keep">
        Keep current baseline
      </Button>
      <Button
        variant="primary"
        icon={<CheckIcon strokeWidth={2.4} />}
        busy={busy}
        onClick={props.onApprove}
        data-testid="visual-approve"
      >
        Approve as new baseline
      </Button>
    </>
  );

  let header: ReactNode;
  if (decision?.kind === 'approved') {
    header = (
      <Header
        tile={
          <Tile tone="passed">
            <CheckIcon className="size-5" strokeWidth={2.4} />
          </Tile>
        }
        title={`Baseline approved · ${pagePath}`}
        chip={
          <Chip
            tone="passed"
            icon={<CheckIcon aria-hidden className="size-3.5" strokeWidth={2.4} />}
          >
            Approved
          </Chip>
        }
        meta={`Approved at ${TIME.format(decision.at)} from run ${runLabel}. The next run compares with this image, so the change is not reported again. The baseline survives deleting this run.`}
      />
    );
  } else if (decision?.kind === 'kept') {
    header = (
      <Header
        tile={
          <Tile tone="neutral">
            <LockIcon className="size-5" />
          </Tile>
        }
        title={`Current baseline kept · ${pagePath}`}
        chip={
          <Chip tone="neutral" icon={<LockIcon aria-hidden className="size-3.5" />}>
            Kept
          </Chip>
        }
        meta="Nothing changed. The next run compares with the same baseline, so this change is reported again until you approve it or the page changes back."
        actions={
          <Button
            variant="primary"
            icon={<CheckIcon strokeWidth={2.4} />}
            busy={busy}
            onClick={props.onApprove}
            data-testid="visual-approve"
          >
            Approve as new baseline
          </Button>
        }
      />
    );
  } else {
    header = (
      <Header
        tile={
          <Tile tone="neutral">
            <ImageIcon className="size-5" />
          </Tile>
        }
        title={mismatch ? `Size changed · ${pagePath}` : `Visual change on ${pagePath}`}
        chip={<SeverityChip severity={severity} />}
        meta={
          mismatch
            ? 'Images of different sizes are not compared pixel by pixel, so the page counts as fully changed. Baselines change only when you approve.'
            : `Compared with the approved baseline · ${viewport} · pixelmatch threshold 0.1. Baselines change only when you approve.`
        }
        actions={actions}
      />
    );
  }

  return (
    <section
      className="rounded-panel border border-line bg-bg-1 p-6"
      data-testid="visual-card"
      data-state={decision?.kind ?? kind}
    >
      <ViewTransition viewKey={headerKey}>{header}</ViewTransition>
      {error === null ? null : (
        <p role="alert" className="mt-3 text-small text-failed">
          {error}
        </p>
      )}

      {mismatch ? null : (
        <div className="mt-6">
          <ChangeMeter ratio={ratio} size={candidateSize ?? baselineSize ?? VISUAL_VIEWPORT} />
        </div>
      )}

      <div className="mt-6 grid gap-4 md:grid-cols-3">
        <Thumbnail slot={images.baseline} caption="Baseline" detail="the approved image" />
        <Thumbnail slot={images.candidate} caption="This run" detail={runLabel} />
        {mismatch ? (
          <SizeOutlines
            baseline={baselineSize ?? VISUAL_VIEWPORT}
            candidate={candidateSize ?? VISUAL_VIEWPORT}
          />
        ) : (
          <Thumbnail slot={images.diff} caption="Diff" detail="changed pixels highlighted" dim />
        )}
      </div>

      <p className="mt-5 text-[13px] leading-5 text-text-3">
        {decision?.kind === 'approved'
          ? "This run's PNG was copied to the project's baselines, outside run folders."
          : "Keeping reports the change again on the next run. Approving copies this run's PNG to the project's baselines, outside run folders."}
      </p>
    </section>
  );
}
