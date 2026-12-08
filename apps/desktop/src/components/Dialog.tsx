import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef } from 'react';
import { Presence } from '../motion/Presence';

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** What a key press in an open dialog does (pure, so the trap is testable without a DOM). */
export function dialogKeyAction(input: {
  key: string;
  shiftKey: boolean;
  /** Escape and a scrim click close the dialog. */
  dismissible: boolean;
  /** Focus is on the first focusable item, or on the panel itself (where focus starts). */
  atStart: boolean;
  atEnd: boolean;
}): 'close' | 'wrap-to-last' | 'wrap-to-first' | null {
  if (input.key === 'Escape') {
    return input.dismissible ? 'close' : null;
  }
  if (input.key !== 'Tab') {
    return null;
  }
  if (input.shiftKey && input.atStart) {
    return 'wrap-to-last';
  }
  if (!input.shiftKey && input.atEnd) {
    return 'wrap-to-first';
  }
  return null;
}

const ICON_TONE = {
  warn: 'bg-warn/14 text-warn',
  accent: 'bg-accent/14 text-accent',
  passed: 'bg-passed/14 text-passed',
  failed: 'bg-failed/14 text-failed',
} as const;

/**
 * Modal dialog: scrim plus a centred panel that enters and leaves through Presence (the scrim
 * only fades). Focus moves into the dialog, stays there while it is open, and returns to where
 * it was when it closes. Escape closes.
 */
export function Dialog({
  open,
  onClose,
  icon,
  iconTone = 'warn',
  title,
  description,
  children,
  footer,
  initialFocus,
  width = 680,
  testId,
  dismissible = true,
  focusKey,
}: {
  open: boolean;
  onClose: () => void;
  icon?: ReactNode;
  /** The icon tile's colour; warn by default (consent and approval questions). */
  iconTone?: keyof typeof ICON_TONE;
  title: ReactNode;
  /** One or two lines under the title, aligned with it; also the dialog's description. */
  description?: ReactNode;
  children: ReactNode;
  footer: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>;
  width?: number;
  testId?: string;
  /**
   * Escape and a scrim click call `onClose` (default). A question whose answer has consequences
   * (the OpenAPI approval) turns this off: only its own buttons answer it.
   */
  dismissible?: boolean;
  /**
   * The identity of what the dialog asks: when it changes while open (the next queued question),
   * focus moves to `initialFocus` again.
   */
  focusKey?: string | undefined;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);
  useEffect(() => {
    onCloseRef.current = onClose;
    dismissibleRef.current = dismissible;
  });

  // A closing dialog stays on screen while it fades out; it is inert at once, so its buttons and
  // fields can no longer be clicked, focused or typed into.
  useLayoutEffect(() => {
    if (panel.current !== null) {
      panel.current.inert = !open;
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = initialFocus?.current ?? panel.current;
    target?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (panel.current === null) {
        return;
      }
      const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = items[0];
      const last = items.at(-1);
      const active = document.activeElement;
      const action = dialogKeyAction({
        key: event.key,
        shiftKey: event.shiftKey,
        dismissible: dismissibleRef.current,
        atStart: active === panel.current || (first !== undefined && active === first),
        atEnd: last !== undefined && active === last,
      });
      if (action === 'close') {
        event.preventDefault();
        onCloseRef.current();
      } else if (action === 'wrap-to-last' && last !== undefined) {
        event.preventDefault();
        last.focus();
      } else if (action === 'wrap-to-first' && first !== undefined) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus();
    };
  }, [open, initialFocus, focusKey]);

  return (
    <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center p-6">
      <Presence show={open} fade className="scrim pointer-events-auto absolute inset-0">
        <div
          aria-hidden
          className="size-full"
          onClick={() => {
            if (dismissible) {
              onClose();
            }
          }}
        />
      </Presence>
      <Presence show={open} className="pointer-events-auto relative w-full">
        <div
          ref={panel}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={description === undefined ? undefined : descriptionId}
          tabIndex={-1}
          data-testid={testId}
          data-dismissible={dismissible}
          className="mx-auto flex max-h-[calc(100vh-48px)] flex-col overflow-hidden rounded-dialog border border-line-2 bg-bg-1 shadow-dialog outline-none"
          style={{ maxWidth: width }}
        >
          {/* The body scrolls inside the viewport; the actions stay in view (600 px windows). */}
          <div className="min-h-0 flex-1 overflow-y-auto px-7 pt-7 pb-6" data-dialog-body>
            <div className="flex items-start gap-4">
              {icon === undefined ? null : (
                <div
                  className={`status-colour grid size-10 shrink-0 place-items-center rounded-card ${ICON_TONE[iconTone]}`}
                >
                  {icon}
                </div>
              )}
              <div className="min-w-0 flex-1">
                <h2 id={titleId} className="pt-1.5 text-[18px] leading-6 font-semibold">
                  {title}
                </h2>
                {description === undefined ? null : (
                  <p id={descriptionId} className="mt-1.5 text-[14px] leading-[22px] text-text-2">
                    {description}
                  </p>
                )}
              </div>
            </div>
            {children}
          </div>
          <div className="flex shrink-0 items-center gap-2 border-t border-line bg-bg-0 px-7 py-4">
            {footer}
          </div>
        </div>
      </Presence>
    </div>
  );
}
