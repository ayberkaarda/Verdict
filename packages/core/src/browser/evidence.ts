import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Page } from 'playwright';
import type { OriginSet } from '../network/index.js';
import type { Redactor } from '../security/index.js';

// Evidence files (SPEC §5.2, §11.1). Text evidence is redacted as a whole immediately before it
// is written. Screenshots cannot be redacted, so sensitive inputs are masked when the image is
// taken, and pages outside the OriginSet are never captured.

/** Inputs and elements painted over in every screenshot (SPEC §11.1). */
export const SCREENSHOT_MASK_SELECTOR = [
  'input[type="password" i]',
  'input[autocomplete*="password" i]',
  'input[autocomplete*="cc-" i]',
  'input[autocomplete*="one-time-code" i]',
  '[data-verdict-mask]',
].join(', ');

export const SCREENSHOT_MASK_COLOR = '#FF00FF';
const SCREENSHOT_QUALITY = 60;

export async function writeRedactedText(
  path: string,
  text: string,
  redactor: Redactor,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, redactor.redact(text), 'utf8');
}

export async function writeRedactedJson(
  path: string,
  value: unknown,
  redactor: Redactor,
): Promise<void> {
  await writeRedactedText(path, `${JSON.stringify(value, null, 2)}\n`, redactor);
}

/**
 * Takes a JPEG (q60) of the viewport with sensitive inputs masked and writes it to `path`.
 * Returns `null` without capturing when the page is outside the OriginSet or the capture fails.
 */
export async function captureScreenshot(
  page: Page,
  path: string,
  originSet: OriginSet,
  timeoutMs: number,
): Promise<string | null> {
  if (!originSet.has(page.url())) return null;
  try {
    const image = await page.screenshot({
      type: 'jpeg',
      quality: SCREENSHOT_QUALITY,
      mask: [page.locator(SCREENSHOT_MASK_SELECTOR)],
      maskColor: SCREENSHOT_MASK_COLOR,
      animations: 'disabled',
      timeout: timeoutMs,
    });
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, image);
    return path;
  } catch {
    return null;
  }
}
