import type { StatusTone, StatusView } from '../engine/types';

const DOT: Record<StatusTone, string> = {
  neutral: 'bg-text-3',
  accent: 'bg-accent',
  passed: 'bg-passed',
  failed: 'bg-failed',
};

/** Engine status: dot plus label (never colour alone), announced politely. */
export function StatusPill({ view }: { view: StatusView }) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="engine-status"
      className="flex h-7 items-center gap-2 rounded-full border border-line bg-bg-1 px-3 text-small"
    >
      <span
        aria-hidden
        className={`status-dot size-2 rounded-full ${DOT[view.tone]} ${view.busy ? 'animate-pulse-soft' : ''}`}
      />
      <span className="text-text-3">Engine</span>
      <span className="font-medium text-text">{view.label}</span>
      {view.detail === undefined ? null : (
        <span className="max-w-60 truncate font-mono text-mono text-text-3">{view.detail}</span>
      )}
    </div>
  );
}
