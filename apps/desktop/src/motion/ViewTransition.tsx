import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { runMotion } from './animate';
import { prefersReducedMotion } from './reduced-motion';
import { viewMotion } from './tokens';

interface ViewEntry {
  id: number;
  key: string;
  node: ReactNode;
}

interface ViewState {
  active: ViewEntry;
  exiting: ViewEntry[];
  nextId: number;
  /** Whether a swap has happened since mount. */
  swapped: boolean;
}

interface ViewTransitionProps {
  /** Identity of the current view. A new key swaps views with a transition. */
  viewKey: string;
  children: ReactNode;
  className?: string;
  /** Animate the first view on mount too (off by default: first paint is instant). */
  animateInitial?: boolean;
}

/**
 * Swaps views in one container. The outgoing view leaves the layout at once (it is pinned over
 * the incoming one while it fades out), so the container takes the new view's size immediately
 * and the incoming view rises in. Use it for page changes and for content that is replaced.
 */
export function ViewTransition({
  viewKey,
  children,
  className,
  animateInitial = false,
}: ViewTransitionProps) {
  const [state, setState] = useState<ViewState>(() => ({
    active: { id: 0, key: viewKey, node: children },
    exiting: [],
    nextId: 1,
    swapped: false,
  }));
  if (viewKey !== state.active.key) {
    setState({
      active: { id: state.nextId, key: viewKey, node: children },
      exiting: [...state.exiting, state.active],
      nextId: state.nextId + 1,
      swapped: true,
    });
  } else if (children !== state.active.node) {
    setState({ ...state, active: { ...state.active, node: children } });
  }

  const handleExited = useCallback((id: number) => {
    setState((current) => ({
      ...current,
      exiting: current.exiting.filter((entry) => entry.id !== id),
    }));
  }, []);

  const animateEnter = state.swapped || animateInitial;
  const views = [...state.exiting, state.active];
  return (
    <div className={`relative ${className ?? ''}`}>
      {views.map((view) => (
        <ViewLayer
          key={view.id}
          id={view.id}
          exiting={view.id !== state.active.id}
          animateEnter={animateEnter}
          onExited={handleExited}
        >
          {view.id === state.active.id ? children : view.node}
        </ViewLayer>
      ))}
    </div>
  );
}

interface ViewLayerProps {
  id: number;
  exiting: boolean;
  animateEnter: boolean;
  onExited: (id: number) => void;
  children: ReactNode;
}

function ViewLayer({ id, exiting, animateEnter, onExited, children }: ViewLayerProps) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) {
      return undefined;
    }
    const reduced = prefersReducedMotion();
    if (!exiting) {
      if (animateEnter) {
        runMotion(element, viewMotion('enter', reduced));
      }
      return undefined;
    }
    const exit = runMotion(element, viewMotion('exit', reduced));
    const remove = () => {
      onExited(id);
    };
    exit.addEventListener('finish', remove, { once: true });
    return () => {
      exit.removeEventListener('finish', remove);
    };
  }, [exiting, animateEnter, id, onExited]);

  return (
    <div
      ref={ref}
      aria-hidden={exiting ? true : undefined}
      className={exiting ? 'pointer-events-none absolute inset-x-0 top-0' : undefined}
    >
      {children}
    </div>
  );
}
