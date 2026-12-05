import type { FindingInfo } from '../engine/history-types';

/** Below this share of changed pixels nothing is reported; above it a Low finding (SPEC §9.5). */
export const LOW_RATIO = 0.01;
/** Above this share the finding is Medium. */
export const MEDIUM_RATIO = 0.1;
/** The fixed viewport visual checks capture at. */
export const VISUAL_VIEWPORT = { width: 1280, height: 800 } as const;

export interface ImageSize {
  width: number;
  height: number;
}

/**
 * Width and height from a base64 PNG's IHDR chunk, without decoding the image; `null` when the
 * data is not a PNG.
 */
export function pngSize(base64: string): ImageSize | null {
  let head: string;
  try {
    head = atob(base64.slice(0, 44));
  } catch {
    return null;
  }
  if (head.length < 24 || head.slice(1, 4) !== 'PNG' || head.slice(12, 16) !== 'IHDR') {
    return null;
  }
  const word = (offset: number) =>
    ((head.charCodeAt(offset) << 24) |
      (head.charCodeAt(offset + 1) << 16) |
      (head.charCodeAt(offset + 2) << 8) |
      head.charCodeAt(offset + 3)) >>>
    0;
  const width = word(16);
  const height = word(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** The changed share from the finding title, `Visual change on /x (3.4 % of pixels)`. */
export function changeRatio(finding: Pick<FindingInfo, 'title' | 'observations'>): number | null {
  const sources = [finding.title, ...finding.observations.map((entry) => entry.text)];
  for (const text of sources) {
    const match = /(\d+(?:\.\d+)?)\s?%/.exec(text);
    if (match?.[1] !== undefined) {
      return Math.min(1, Number(match[1]) / 100);
    }
  }
  return null;
}

/** The engine counts a capture of another size as fully changed and says so. */
export function isSizeMismatch(finding: Pick<FindingInfo, 'observations'>): boolean {
  return finding.observations.some((entry) => entry.text.includes('different size'));
}

/** The page path a visual finding is about. */
export function visualPagePath(finding: Pick<FindingInfo, 'target' | 'pageUrl'>): string {
  if (finding.target !== null) return finding.target;
  if (finding.pageUrl !== null && URL.canParse(finding.pageUrl)) {
    const url = new URL(finding.pageUrl);
    return `${url.pathname}${url.search}`;
  }
  return finding.pageUrl ?? 'this page';
}

/**
 * The marker position on the ChangeMeter, 0 to 1. The scale is piecewise so the 1 % band stays
 * readable: 0–1 % takes the first 12 %, 1–10 % up to 70 %, 10–20 %+ the rest.
 */
export function meterPosition(ratio: number): number {
  const value = Math.max(0, ratio);
  if (value <= LOW_RATIO) return (value / LOW_RATIO) * 0.12;
  if (value <= MEDIUM_RATIO)
    return 0.12 + ((value - LOW_RATIO) / (MEDIUM_RATIO - LOW_RATIO)) * 0.58;
  return Math.min(1, 0.7 + ((value - MEDIUM_RATIO) / MEDIUM_RATIO) * 0.3);
}

/** `3.4%`, `0.0%`, `100%`. */
export function percentText(ratio: number): string {
  const value = ratio * 100;
  return `${value >= 99.95 ? '100' : value.toFixed(1)}%`;
}
