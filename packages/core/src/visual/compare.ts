import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

// Pixel comparison for visual regression (SPEC §9.5). Images are PNG (lossless); pixelmatch runs
// with threshold 0.1. When the two images differ in size, the comparison is reported as 100 %
// changed (a layout that changed the page's dimensions is at least a medium change) and the diff
// image is drawn over both images padded to the larger size, so it still shows where they differ.

/** pixelmatch threshold (SPEC §9.5). */
export const PIXEL_THRESHOLD = 0.1;
/** Ratios above this are a `low` finding. */
export const LOW_RATIO = 0.01;
/** Ratios above this are a `medium` finding. */
export const MEDIUM_RATIO = 0.1;

export type VisualSeverity = 'low' | 'medium';

/** The result of comparing a current image with its baseline. */
export interface ImageComparison {
  /** Changed pixels over all pixels, 0..1; 1 when the sizes differ. */
  readonly ratio: number;
  readonly changedPixels: number;
  readonly totalPixels: number;
  readonly sizeMismatch: boolean;
  /** PNG of the differences (changed pixels in red over a faded current image). */
  readonly diffPng: Buffer;
}

/** The finding severity for a changed-pixel ratio, or `null` when the change is below 1 %. */
export function severityForRatio(ratio: number): VisualSeverity | null {
  if (ratio > MEDIUM_RATIO) return 'medium';
  if (ratio > LOW_RATIO) return 'low';
  return null;
}

/** A PNG file signature check; it does not decode the image. */
export function isPng(data: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return data.length >= signature.length && signature.every((byte, i) => data[i] === byte);
}

interface Raster {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

function decode(png: Uint8Array, label: string): Raster {
  if (!isPng(png)) throw new Error(`${label} is not a PNG image`);
  const image = PNG.sync.read(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
  return { width: image.width, height: image.height, data: image.data };
}

/** Copies `image` into the top-left corner of a transparent `width` x `height` raster. */
function pad(image: Raster, width: number, height: number): Uint8Array {
  if (image.width === width && image.height === height) return image.data;
  const out = new Uint8Array(width * height * 4);
  const rowBytes = image.width * 4;
  for (let y = 0; y < image.height; y++) {
    out.set(image.data.subarray(y * rowBytes, (y + 1) * rowBytes), y * width * 4);
  }
  return out;
}

/** Compares two PNG images (SPEC §9.5); see the module comment for the size-mismatch policy. */
export function compareImages(baselinePng: Uint8Array, currentPng: Uint8Array): ImageComparison {
  const baseline = decode(baselinePng, 'baseline');
  const current = decode(currentPng, 'current image');
  const width = Math.max(baseline.width, current.width);
  const height = Math.max(baseline.height, current.height);
  const sizeMismatch = baseline.width !== current.width || baseline.height !== current.height;
  const diff = new PNG({ width, height });
  const changedPixels = pixelmatch(
    pad(baseline, width, height),
    pad(current, width, height),
    diff.data,
    width,
    height,
    { threshold: PIXEL_THRESHOLD },
  );
  const totalPixels = width * height;
  return {
    ratio: sizeMismatch ? 1 : totalPixels === 0 ? 0 : changedPixels / totalPixels,
    changedPixels,
    totalPixels,
    sizeMismatch,
    diffPng: PNG.sync.write(diff),
  };
}
