import type { Viewport } from '@verdict/shared';
import type { Locator, Page } from 'playwright';
import { SCREENSHOT_MASK_COLOR, SCREENSHOT_MASK_SELECTOR } from '../browser/evidence.js';
import type { OriginSet } from '../network/index.js';

// Visual-regression capture (SPEC §9.5, §11.1). A lossless PNG of the viewport at a fixed size,
// with animations stopped and the caret hidden so repeated captures of an unchanged page are
// identical. Sensitive inputs are masked in every frame exactly like evidence screenshots, and a
// page outside the run's OriginSet is never captured.

/** The viewport visual baselines are taken at unless the caller picks another one. */
export const DEFAULT_VISUAL_VIEWPORT: Viewport = { width: 1280, height: 720 };

export interface VisualCaptureOptions {
  readonly originSet: OriginSet;
  readonly viewport?: Viewport;
  readonly timeoutMs: number;
}

/** Mask locators for every live frame; `null` when a frame cannot be queried (fail closed). */
async function masks(page: Page, timeoutMs: number): Promise<Locator[] | null> {
  const out: Locator[] = [];
  for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    const locator = frame.locator(SCREENSHOT_MASK_SELECTOR);
    try {
      await withTimeout(locator.count(), timeoutMs);
    } catch {
      if (frame.isDetached()) continue;
      return null;
    }
    out.push(locator);
  }
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('timed out'));
      }, ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Sets the page to the fixed viewport and takes a PNG of it. Returns `null` without capturing
 * when the page is outside the OriginSet, a frame cannot be masked, or the capture fails.
 */
export async function captureVisual(
  page: Page,
  options: VisualCaptureOptions,
): Promise<Buffer | null> {
  if (!options.originSet.has(page.url())) return null;
  const viewport = options.viewport ?? DEFAULT_VISUAL_VIEWPORT;
  try {
    const current = page.viewportSize();
    if (current?.width !== viewport.width || current.height !== viewport.height) {
      await page.setViewportSize(viewport);
    }
    const mask = await masks(page, options.timeoutMs);
    if (mask === null) return null;
    // The page may have navigated away while the frames were checked.
    if (!options.originSet.has(page.url())) return null;
    return await page.screenshot({
      type: 'png',
      fullPage: false,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
      mask,
      maskColor: SCREENSHOT_MASK_COLOR,
      timeout: options.timeoutMs,
    });
  } catch {
    return null;
  }
}
