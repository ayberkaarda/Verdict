/**
 * Motion tokens for scripted (Web Animations API) motion. The same values exist as CSS custom
 * properties in `index.css` (`--ease-*`, `--duration-*`, `--motion-*`); a test keeps them equal.
 */
export const ease = {
  /** Entering and exiting elements, press feedback. */
  out: 'cubic-bezier(0.23, 1, 0.32, 1)',
  /** Elements moving or morphing on screen. */
  inOut: 'cubic-bezier(0.77, 0, 0.175, 1)',
  /** Drawers and sheets. */
  drawer: 'cubic-bezier(0.32, 0.72, 0, 1)',
} as const;

/** Durations in milliseconds. */
export const duration = {
  press: 120,
  hover: 150,
  state: 200,
  enter: 220,
  exit: 160,
  viewEnter: 240,
  viewExit: 160,
} as const;

export const distance = {
  pressScale: 0.97,
  enterScale: 0.98,
  /** Vertical travel of an entering panel, in px. */
  rise: 6,
  /** Blur that bridges a crossfade between two views, in px. */
  blur: 2,
} as const;

export interface MotionSpec {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
}

/**
 * A panel entering (`enter`) or leaving (`exit`): fade plus a short rise and a slight scale.
 * With reduced motion it is an opacity-only fade.
 */
export function panelMotion(phase: 'enter' | 'exit', reduced: boolean): MotionSpec {
  const hidden: Keyframe = reduced
    ? { opacity: 0 }
    : {
        opacity: 0,
        transform: `translateY(${String(distance.rise)}px) scale(${String(distance.enterScale)})`,
      };
  const shown: Keyframe = reduced ? { opacity: 1 } : { opacity: 1, transform: 'none' };
  return phase === 'enter'
    ? {
        keyframes: [hidden, shown],
        options: { duration: duration.enter, easing: ease.out },
      }
    : {
        keyframes: [hidden],
        options: { duration: duration.exit, easing: ease.out, fill: 'forwards' },
      };
}

/**
 * One view of a view swap. The incoming view rises in while the outgoing one fades out in place,
 * both through a light blur that merges them into one change. Reduced motion: opacity only.
 */
export function viewMotion(phase: 'enter' | 'exit', reduced: boolean): MotionSpec {
  if (phase === 'enter') {
    return {
      keyframes: reduced
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            {
              opacity: 0,
              transform: `translateY(${String(distance.rise)}px)`,
              filter: `blur(${String(distance.blur)}px)`,
            },
            { opacity: 1, transform: 'none', filter: 'blur(0px)' },
          ],
      options: { duration: duration.viewEnter, easing: ease.out },
    };
  }
  return {
    keyframes: reduced
      ? [{ opacity: 0 }]
      : [{ opacity: 0, filter: `blur(${String(distance.blur)}px)` }],
    options: { duration: duration.viewExit, easing: ease.out, fill: 'forwards' },
  };
}
