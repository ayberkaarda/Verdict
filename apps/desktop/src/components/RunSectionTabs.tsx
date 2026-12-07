import { type KeyboardEvent, type ReactNode, useId, useRef } from 'react';
import type { RunTab } from '../app/nav';
import { ViewTransition } from '../motion/ViewTransition';

export interface RunTabItem {
  key: RunTab;
  label: string;
  count?: number | undefined;
}

/**
 * The sections of a finished run (DESIGN.md "Run section tabs"): 38 px tabs with an inset accent
 * underline, counts in text-3. Arrow keys move between tabs (roving tabindex); the section swaps
 * through ViewTransition, which falls back to a fade under reduced motion.
 */
export function RunSectionTabs({
  items,
  active,
  onChange,
  children,
}: {
  items: readonly RunTabItem[];
  active: RunTab;
  onChange: (tab: RunTab) => void;
  children: ReactNode;
}) {
  const base = useId();
  const refs = useRef(new Map<RunTab, HTMLButtonElement>());
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = items.findIndex((item) => item.key === active);
    const next =
      event.key === 'ArrowRight'
        ? (index + 1) % items.length
        : event.key === 'ArrowLeft'
          ? (index - 1 + items.length) % items.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : null;
    if (next === null) {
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
    <div>
      <div
        role="tablist"
        aria-label="Run sections"
        onKeyDown={onKey}
        className="flex flex-wrap gap-x-1 border-b border-line"
      >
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
              data-testid={`run-tab-${item.key}`}
              onClick={() => {
                onChange(item.key);
              }}
              className={`tab flex h-[38px] items-center gap-2 px-3 text-[14px] ${
                selected ? 'font-semibold text-text' : 'text-text-2'
              }`}
            >
              {item.label}
              {item.count === undefined ? null : (
                <span className="font-normal text-text-3 tabular-nums">{String(item.count)}</span>
              )}
            </button>
          );
        })}
      </div>
      <div
        role="tabpanel"
        id={`${base}-panel`}
        aria-labelledby={`${base}-tab-${active}`}
        className="pt-5"
      >
        <ViewTransition viewKey={active}>{children}</ViewTransition>
      </div>
    </div>
  );
}
