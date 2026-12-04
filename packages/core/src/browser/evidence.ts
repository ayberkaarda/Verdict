import { lstat, mkdir, open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright';
import type { OriginSet } from '../network/index.js';
import { realpathNative } from '../policy/index.js';
import type { Redactor } from '../security/index.js';

// Evidence files (SPEC §5.2, §6, §11.1). Every file goes through one EvidenceWriter rooted at the
// canonical data directory: each directory on the way is created and checked to be a real
// directory (never a symlink or a Windows junction), files are created exclusively, and the open
// handle is verified to be the file at the expected canonical path before a byte is written. So
// a `runs` folder (or any other component) redirected elsewhere never receives evidence.
// Text evidence is redacted as a whole immediately before it is written. Screenshots cannot be
// redacted, so sensitive inputs are masked in every frame when the image is taken, and pages
// outside the OriginSet are never captured.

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

/** A path component the writer creates: no separators, no dot names, no device names. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;

/** An evidence path that is not a plain file below the data directory. */
export class EvidencePathError extends Error {
  override readonly name = 'EvidencePathError';
}

function checkSegment(segment: string): string {
  if (!SEGMENT.test(segment) || DEVICE_NAME.test(segment) || segment.endsWith('.')) {
    throw new EvidencePathError(`not a valid evidence path component: ${JSON.stringify(segment)}`);
  }
  return segment;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

/** Writes evidence below `<canonical data dir>/<scope...>/`; see the module comment. */
export class EvidenceWriter {
  /** The canonical data directory. */
  readonly root: string;
  private readonly scopeSegments: readonly string[];

  private constructor(root: string, scopeSegments: readonly string[]) {
    this.root = root;
    this.scopeSegments = scopeSegments;
  }

  /** Creates `dataDir` if needed and roots a writer at its canonical path. */
  static async open(dataDir: string): Promise<EvidenceWriter> {
    await mkdir(dataDir, { recursive: true });
    return new EvidenceWriter(await realpathNative(dataDir), []);
  }

  /** A writer for a sub-directory, such as `runs/<runId>`. */
  scope(...segments: string[]): EvidenceWriter {
    return new EvidenceWriter(this.root, [...this.scopeSegments, ...segments.map(checkSegment)]);
  }

  /** Absolute path of the scope directory (it may not exist yet). */
  get dir(): string {
    return join(this.root, ...this.scopeSegments);
  }

  /** Writes `data` to `<scope>/<segments>` and returns the absolute path. */
  async write(segments: readonly string[], data: string | Uint8Array): Promise<string> {
    const names = [...this.scopeSegments, ...segments.map(checkSegment)];
    const fileName = names.pop();
    if (fileName === undefined) throw new EvidencePathError('an evidence file needs a name');
    let dir = this.root;
    for (const name of names) dir = await this.ensureDirectory(dir, name);
    const target = join(dir, fileName);
    // Exclusive create: an existing file, symlink or junction at the target is never followed.
    const handle = await open(target, 'wx');
    try {
      const [opened, expected] = await Promise.all([
        handle.stat({ bigint: true }),
        stat(target, { bigint: true }),
      ]);
      const canonical = await realpathNative(target);
      if (
        opened.dev !== expected.dev ||
        opened.ino !== expected.ino ||
        !samePath(canonical, target)
      ) {
        throw new EvidencePathError(`${target} was redirected while it was created`);
      }
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    return target;
  }

  async writeRedactedText(
    segments: readonly string[],
    text: string,
    redactor: Redactor,
  ): Promise<string> {
    return this.write(segments, redactor.redact(text));
  }

  async writeRedactedJson(
    segments: readonly string[],
    value: unknown,
    redactor: Redactor,
  ): Promise<string> {
    return this.writeRedactedText(segments, `${JSON.stringify(value, null, 2)}\n`, redactor);
  }

  /** Creates (or accepts) `parent/name` as a real directory at its canonical path. */
  private async ensureDirectory(parent: string, name: string): Promise<string> {
    const path = join(parent, name);
    try {
      await mkdir(path);
    } catch (error) {
      if (!isErrorCode(error, 'EEXIST')) throw error;
    }
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new EvidencePathError(`${path} is not a plain directory`);
    }
    // Catches redirections lstat cannot see (for example a reparse point that is not a link).
    if (!samePath(await realpathNative(path), path)) {
      throw new EvidencePathError(`${path} resolves outside the data directory`);
    }
    return path;
  }
}

/**
 * Mask locators for every frame of the page, the main frame and all child frames, because the
 * screenshot paints visible child frames too. Returns `null` when a live frame cannot be
 * queried: its sensitive fields could not be masked, so nothing may be captured.
 */
async function masksForEveryFrame(page: Page, timeoutMs: number): Promise<Locator[] | null> {
  const masks: Locator[] = [];
  for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    const locator = frame.locator(SCREENSHOT_MASK_SELECTOR);
    try {
      // Proves the frame's document can be queried before the image is taken.
      await withTimeout(locator.count(), timeoutMs);
    } catch {
      if (frame.isDetached()) continue;
      return null;
    }
    masks.push(locator);
  }
  return masks;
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
 * Takes a JPEG (q60) of the viewport with sensitive inputs masked in every frame. Returns the
 * image, or `null` without capturing when the page is outside the OriginSet, a frame cannot be
 * masked, or the capture fails.
 */
export async function captureScreenshot(
  page: Page,
  originSet: OriginSet,
  timeoutMs: number,
): Promise<Buffer | null> {
  if (!originSet.has(page.url())) return null;
  try {
    const mask = await masksForEveryFrame(page, timeoutMs);
    if (mask === null) return null;
    return await page.screenshot({
      type: 'jpeg',
      quality: SCREENSHOT_QUALITY,
      mask,
      maskColor: SCREENSHOT_MASK_COLOR,
      animations: 'disabled',
      timeout: timeoutMs,
    });
  } catch {
    return null;
  }
}
