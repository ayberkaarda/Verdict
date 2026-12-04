// The stylesheet is read from disk: Vitest blanks CSS modules, `?raw` included.
// eslint-disable-next-line no-restricted-imports -- test-only access to the source file
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { distance, duration, ease, panelMotion, viewMotion } from '../src/motion/tokens';

const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');

function cssToken(name: string): string {
  const match = new RegExp(String.raw`--${name}:\s*([^;]+);`).exec(css);
  if (match?.[1] === undefined) {
    throw new Error(`--${name} is not defined in index.css`);
  }
  return match[1].trim();
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

describe('motion tokens', () => {
  it('keeps the TypeScript easings equal to the CSS theme', () => {
    expect(cssToken('ease-out')).toBe(ease.out);
    expect(cssToken('ease-in-out')).toBe(ease.inOut);
    expect(cssToken('ease-drawer')).toBe(ease.drawer);
  });

  it('keeps the TypeScript durations and distances equal to the CSS theme', () => {
    for (const [name, value] of Object.entries(duration)) {
      expect(cssToken(`duration-${kebab(name)}`)).toBe(`${String(value)}ms`);
    }
    expect(cssToken('motion-press-scale')).toBe(String(distance.pressScale));
    expect(cssToken('motion-enter-scale')).toBe(String(distance.enterScale));
    expect(cssToken('motion-rise')).toBe(`${String(distance.rise)}px`);
    expect(cssToken('motion-blur')).toBe(`${String(distance.blur)}px`);
  });

  it('keeps UI motion short and exits faster than entrances', () => {
    for (const value of Object.values(duration)) {
      expect(value).toBeLessThanOrEqual(300);
    }
    expect(duration.exit).toBeLessThan(duration.enter);
    expect(duration.viewExit).toBeLessThan(duration.viewEnter);
  });

  it('drops movement but keeps the fade with reduced motion', () => {
    for (const spec of [
      panelMotion('enter', true),
      panelMotion('exit', true),
      viewMotion('enter', true),
      viewMotion('exit', true),
    ]) {
      for (const frame of spec.keyframes) {
        expect(frame).not.toHaveProperty('transform');
        expect(frame).not.toHaveProperty('filter');
        expect(frame).toHaveProperty('opacity');
      }
    }
  });

  it('never enters from nothing: panels start at a visible scale', () => {
    const [from] = panelMotion('enter', false).keyframes;
    expect(from?.['transform']).toContain(`scale(${String(distance.enterScale)})`);
    expect(distance.enterScale).toBeGreaterThanOrEqual(0.9);
  });
});
