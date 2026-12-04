import type { MotionSpec } from './tokens';

const ANIMATED_PROPERTIES = ['opacity', 'transform', 'filter'] as const;

/**
 * Runs `spec` on `element`, interrupting whatever motion is running there. An interrupted
 * animation is frozen at its current value first, so the new one continues from where the
 * element is instead of jumping back to the start.
 */
export function runMotion(element: HTMLElement, spec: MotionSpec): Animation {
  const running = element.getAnimations();
  for (const animation of running) {
    try {
      animation.commitStyles();
    } catch {
      // Not rendered (for example display: none): nothing to freeze.
    }
    animation.cancel();
  }
  const keyframes = running.length > 0 ? spec.keyframes.slice(-1) : spec.keyframes;
  const animation = element.animate(keyframes, spec.options);
  animation.addEventListener(
    'finish',
    () => {
      for (const property of ANIMATED_PROPERTIES) {
        element.style.removeProperty(property);
      }
    },
    { once: true },
  );
  return animation;
}
