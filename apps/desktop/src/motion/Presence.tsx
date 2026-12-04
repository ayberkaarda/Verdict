import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { runMotion } from './animate';
import { prefersReducedMotion } from './reduced-motion';
import { panelMotion } from './tokens';

interface PresenceProps {
  /** Whether the content should be on screen. */
  show: boolean;
  children: ReactNode;
  className?: string;
  /** Opacity only, for layers that must not move (a full-screen scrim). */
  fade?: boolean;
}

/**
 * Mounts its content with an enter animation and keeps it mounted until the exit animation has
 * finished. Toggling `show` mid-animation reverses smoothly from the current state.
 */
export function Presence({ show, children, className, fade = false }: PresenceProps) {
  const [mounted, setMounted] = useState(show);
  const [lastShown, setLastShown] = useState<ReactNode>(children);
  if (show && !mounted) {
    setMounted(true);
  }
  if (show && lastShown !== children) {
    setLastShown(children);
  }

  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null || !mounted) {
      return undefined;
    }
    const reduced = fade || prefersReducedMotion();
    if (show) {
      runMotion(element, panelMotion('enter', reduced));
      return undefined;
    }
    const exit = runMotion(element, panelMotion('exit', reduced));
    const unmount = () => {
      setMounted(false);
    };
    exit.addEventListener('finish', unmount, { once: true });
    return () => {
      exit.removeEventListener('finish', unmount);
    };
  }, [show, mounted, fade]);

  if (!mounted) {
    return null;
  }
  return (
    <div ref={ref} className={className} aria-hidden={show ? undefined : true}>
      {show ? children : lastShown}
    </div>
  );
}
