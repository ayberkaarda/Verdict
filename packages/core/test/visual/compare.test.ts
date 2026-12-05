import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { compareImages, isPng, severityForRatio } from '../../src/visual/index.js';

/** A white `width` x `height` PNG with the first `changedRows` rows painted black. */
function png(width: number, height: number, changedRows = 0): Buffer {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const value = y < changedRows ? 0 : 255;
      image.data[i] = value;
      image.data[i + 1] = value;
      image.data[i + 2] = value;
      image.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(image);
}

describe('severityForRatio', () => {
  it('maps the SPEC thresholds: >1 % low, >10 % medium', () => {
    expect(severityForRatio(0)).toBeNull();
    expect(severityForRatio(0.01)).toBeNull();
    expect(severityForRatio(0.0101)).toBe('low');
    expect(severityForRatio(0.1)).toBe('low');
    expect(severityForRatio(0.1001)).toBe('medium');
    expect(severityForRatio(1)).toBe('medium');
  });
});

describe('compareImages', () => {
  it('reports identical images as unchanged', () => {
    const result = compareImages(png(100, 100), png(100, 100));
    expect(result).toMatchObject({ ratio: 0, changedPixels: 0, sizeMismatch: false });
    expect(isPng(result.diffPng)).toBe(true);
  });

  it('counts changed pixels: 5 of 100 rows is a low change, 20 is medium', () => {
    const low = compareImages(png(100, 100), png(100, 100, 5));
    expect(low.ratio).toBeCloseTo(0.05);
    expect(severityForRatio(low.ratio)).toBe('low');
    const medium = compareImages(png(100, 100), png(100, 100, 20));
    expect(medium.ratio).toBeCloseTo(0.2);
    expect(severityForRatio(medium.ratio)).toBe('medium');
  });

  it('ignores a change below 1 %', () => {
    const result = compareImages(png(200, 100), png(200, 100, 1));
    expect(result.ratio).toBeCloseTo(0.01);
    expect(severityForRatio(result.ratio)).toBeNull();
  });

  it('treats a size mismatch as 100 % changed and draws the diff at the larger size', () => {
    const result = compareImages(png(100, 100), png(100, 120));
    expect(result.sizeMismatch).toBe(true);
    expect(result.ratio).toBe(1);
    const diff = PNG.sync.read(result.diffPng);
    expect([diff.width, diff.height]).toEqual([100, 120]);
  });

  it('refuses data that is not a PNG', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(isPng(jpeg)).toBe(false);
    expect(() => compareImages(png(10, 10), jpeg)).toThrow(/not a PNG/);
  });
});
