import { afterEach, describe, expect, it, vi } from 'vitest';
import { runExit } from '../src/motion/Presence';
import { panelMotion, viewMotion } from '../src/motion/tokens';

// A hidden document (the E2E window, a minimised app on some platforms) renders no frames, so a
// Web Animation never finishes there. Exit layers (ViewTransition, Presence) must not wait for
// it, or the outgoing view stays mounted for good.

interface FakeElement {
  element: HTMLElement;
  animations: EventTarget[];
}

function fakeElement(): FakeElement {
  const animations: EventTarget[] = [];
  const element = {
    getAnimations: () => [],
    animate: () => {
      const animation = new EventTarget();
      animations.push(animation);
      return animation;
    },
    style: { removeProperty: () => '' },
  } as unknown as HTMLElement;
  return { element, animations };
}

function withVisibility(state: DocumentVisibilityState): void {
  vi.stubGlobal('document', { visibilityState: state });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('exit motion in a hidden document', () => {
  it('a hidden document removes the exiting layer at once, without animating', () => {
    withVisibility('hidden');
    for (const spec of [viewMotion('exit', false), panelMotion('exit', false)]) {
      const { element, animations } = fakeElement();
      const done = vi.fn();
      runExit(element, spec, done);
      expect(done).toHaveBeenCalledTimes(1);
      expect(animations).toHaveLength(0);
    }
  });

  it('a visible document still waits for the exit animation to finish', () => {
    withVisibility('visible');
    const { element, animations } = fakeElement();
    const done = vi.fn();
    runExit(element, viewMotion('exit', false), done);
    expect(animations).toHaveLength(1);
    expect(done).not.toHaveBeenCalled();
    animations[0]?.dispatchEvent(new Event('finish'));
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('an interrupted exit no longer removes the layer when its animation ends', () => {
    withVisibility('visible');
    const { element, animations } = fakeElement();
    const done = vi.fn();
    const stop = runExit(element, panelMotion('exit', false), done);
    stop();
    animations[0]?.dispatchEvent(new Event('finish'));
    expect(done).not.toHaveBeenCalled();
  });
});
