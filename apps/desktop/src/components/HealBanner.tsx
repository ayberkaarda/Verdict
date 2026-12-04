import { Button } from './Button';
import { ArrowIcon, CheckIcon, PlusRingIcon } from './icons';

export interface HealBannerModel {
  /** 1-based step number. */
  step: number;
  oldLocator: string;
  newLocator: string;
  matched: string[];
  /** The revision an approval creates; `null` when unknown. */
  nextRevision: number | null;
  /** The spec moved past the heal's revision: it can only be rejected. */
  stale: boolean;
}

/** "data-testid and role button" from the matched identifiers. */
function matchedText(matched: readonly string[]): string {
  if (matched.length <= 1) {
    return matched[0] ?? 'its last passing fingerprint';
  }
  return `${matched.slice(0, -1).join(', ')} and ${matched.at(-1) ?? ''}`;
}

/**
 * A locator heal waiting for approval (SPEC §9.2): what changed (old → new locator), what the new
 * element was matched by, and Reject / Approve as the next revision.
 */
export function HealBanner({
  heal,
  busy,
  error,
  onApprove,
  onReject,
}: {
  heal: HealBannerModel;
  busy: 'approve' | 'reject' | null;
  error: string | null;
  onApprove: () => void;
  onReject: () => void;
}) {
  return (
    <section
      aria-labelledby="heal-banner-title"
      data-testid="heal-banner"
      className="flex flex-wrap items-center gap-x-6 gap-y-4 rounded-panel border border-healed/35 bg-healed/9 px-5 py-4"
    >
      <PlusRingIcon
        aria-hidden
        className="size-5 shrink-0 self-start text-healed"
        strokeWidth={2}
      />
      <div className="min-w-0 flex-1 basis-[420px]">
        <h2 id="heal-banner-title" className="text-[14px] leading-5 font-semibold text-text">
          Locator healed at step {String(heal.step)} ·{' '}
          {heal.stale ? 'the spec has changed since' : 'waiting for your approval'}
        </h2>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-mono">
          <span className="text-text-3 line-through decoration-text-3/60">{heal.oldLocator}</span>
          <ArrowIcon aria-label="replaced by" className="size-3.5 shrink-0 text-text-3" />
          <span className="text-healed">{heal.newLocator}</span>
        </p>
        <p className="mt-1 text-text-2">
          Matched by {matchedText(heal.matched)}.{' '}
          {heal.stale
            ? 'It can no longer be approved; reject it and let the next run heal again.'
            : 'Until you decide, runs report this step as passed with heal.'}
        </p>
        {error === null ? null : (
          <p role="alert" className="mt-1 text-small text-failed">
            {error}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          variant="ghost"
          busy={busy === 'reject'}
          disabled={busy !== null}
          onClick={onReject}
          data-testid="heal-reject"
        >
          Reject
        </Button>
        {heal.stale ? null : (
          <Button
            variant="primary"
            icon={<CheckIcon />}
            busy={busy === 'approve'}
            disabled={busy !== null}
            onClick={onApprove}
            data-testid="heal-approve"
          >
            {heal.nextRevision === null ? 'Approve' : `Approve as rev ${String(heal.nextRevision)}`}
          </Button>
        )}
      </div>
    </section>
  );
}
