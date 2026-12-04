import { type KeyboardEvent, type ReactNode, useId, useRef } from 'react';
import { ViewTransition } from '../motion/ViewTransition';
import { CheckIcon } from './icons';

export interface TabItem<K extends string> {
  key: K;
  label: string;
  /** A count marker after the label. */
  count?: number | undefined;
  /** A check marker after the label, with its spoken meaning. */
  ok?: string | undefined;
}

/**
 * Tabs with an inset accent underline (DESIGN.md). Arrow keys move between tabs (roving
 * tabindex); the panel swaps through ViewTransition, which falls back to a fade under reduced
 * motion.
 */
export function Tabs<K extends string>({
  label,
  items,
  active,
  onChange,
  children,
  testId,
  right,
}: {
  label: string;
  /** Shown at the end of the tab row. */
  right?: ReactNode;
  items: readonly TabItem<K>[];
  active: K;
  onChange: (key: K) => void;
  children: ReactNode;
  testId?: string;
}) {
  const base = useId();
  const refs = useRef(new Map<K, HTMLButtonElement>());

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = items.findIndex((item) => item.key === active);
    let next: number;
    if (event.key === 'ArrowRight') {
      next = (index + 1) % items.length;
    } else if (event.key === 'ArrowLeft') {
      next = (index - 1 + items.length) % items.length;
    } else if (event.key === 'Home') {
      next = 0;
    } else if (event.key === 'End') {
      next = items.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const item = items[next];
    if (item !== undefined) {
      onChange(item.key);
      refs.current.get(item.key)?.focus();
    }
  };

  return (
    <section className="rounded-panel border border-line bg-bg-1" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 border-b border-line px-4">
        <div role="tablist" aria-label={label} onKeyDown={onKey} className="flex flex-wrap gap-x-2">
          {items.map((item) => {
            const selected = item.key === active;
            return (
              <button
                key={item.key}
                ref={(node) => {
                  if (node === null) {
                    refs.current.delete(item.key);
                  } else {
                    refs.current.set(item.key, node);
                  }
                }}
                type="button"
                role="tab"
                id={`${base}-tab-${item.key}`}
                aria-selected={selected}
                aria-controls={`${base}-panel`}
                tabIndex={selected ? 0 : -1}
                data-testid={`tab-${item.key}`}
                onClick={() => {
                  onChange(item.key);
                }}
                className={`tab flex h-12 items-center gap-2 px-2.5 text-[14px] ${
                  selected ? 'font-semibold text-text' : 'text-text-2'
                }`}
              >
                {item.label}
                {item.count === undefined ? null : (
                  <span className="min-w-5 rounded-chip bg-bg-3 px-1.5 text-center text-small font-medium text-text-2 tabular-nums">
                    {String(item.count)}
                  </span>
                )}
                {item.ok === undefined ? null : (
                  <>
                    <CheckIcon aria-hidden className="size-3.5 text-passed" strokeWidth={2.4} />
                    <span className="sr-only">{item.ok}</span>
                  </>
                )}
              </button>
            );
          })}
        </div>
        {right === undefined ? null : <div className="flex items-center gap-3 py-2">{right}</div>}
      </div>
      <div
        role="tabpanel"
        id={`${base}-panel`}
        aria-labelledby={`${base}-tab-${active}`}
        tabIndex={0}
        className="outline-offset-[-2px]"
      >
        <ViewTransition viewKey={active}>{children}</ViewTransition>
      </div>
    </section>
  );
}
