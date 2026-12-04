import { type ReactNode, type RefObject, useEffect, useId, useRef } from 'react';
import { Presence } from '../motion/Presence';

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Modal dialog: scrim plus a centred panel that enters and leaves through Presence (the scrim
 * only fades). Focus moves into the dialog, stays there while it is open, and returns to where
 * it was when it closes. Escape closes.
 */
export function Dialog({
  open,
  onClose,
  icon,
  title,
  description,
  children,
  footer,
  initialFocus,
  width = 680,
  testId,
}: {
  open: boolean;
  onClose: () => void;
  icon?: ReactNode;
  title: ReactNode;
  /** One or two lines under the title, aligned with it; also the dialog's description. */
  description?: ReactNode;
  children: ReactNode;
  footer: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>;
  width?: number;
  testId?: string;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = initialFocus?.current ?? panel.current;
    target?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || panel.current === null) {
        return;
      }
      const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = items[0];
      const last = items.at(-1);
      if (first === undefined || last === undefined) {
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus();
    };
  }, [open, initialFocus]);

  return (
    <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center p-6">
      <Presence show={open} fade className="scrim pointer-events-auto absolute inset-0">
        <div
          aria-hidden
          className="size-full"
          onClick={() => {
            onClose();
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
          className="mx-auto overflow-hidden rounded-dialog border border-line-2 bg-bg-1 shadow-dialog outline-none"
          style={{ maxWidth: width }}
        >
          <div className="px-7 pt-7 pb-6">
            <div className="flex items-start gap-4">
              {icon === undefined ? null : (
                <div className="grid size-10 shrink-0 place-items-center rounded-card bg-warn/14 text-warn">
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
          <div className="flex items-center gap-2 border-t border-line bg-bg-0 px-7 py-4">
            {footer}
          </div>
        </div>
      </Presence>
    </div>
  );
}
