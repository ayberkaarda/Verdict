import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { freePort, repoRoot, stopProcess } from './app';
import { type PageDriver, waitFor } from './driver';

// Shared steps of the desktop scenarios. Everything goes through the page driver's DOM-level
// operations: the window is never shown.

/** `[data-testid="<id>"]`. */
export function byTestId(id: string): string {
  return `[data-testid="${id}"]`;
}

/** Waits until `selector` matches an element; returns its text content. */
export function waitForText(
  driver: PageDriver,
  what: string,
  selector: string,
  accept: (text: string) => boolean = () => true,
  timeoutMs = 30_000,
): Promise<string> {
  return waitFor(
    what,
    () => driver.text(selector),
    (text): text is string => text !== null && accept(text),
    timeoutMs,
  ) as Promise<string>;
}

/** Waits until nothing matches `selector`. */
export async function waitForGone(
  driver: PageDriver,
  what: string,
  selector: string,
  timeoutMs = 30_000,
): Promise<void> {
  await waitFor(
    what,
    () => driver.text(selector),
    (text) => text === null,
    timeoutMs,
  );
}

/** An attribute of the first element matching `selector`, or `null`. */
export function attribute(
  driver: PageDriver,
  selector: string,
  name: string,
): Promise<string | null> {
  return driver.evaluate<string | null>(
    `document.querySelector(${JSON.stringify(selector)})?.getAttribute(${JSON.stringify(name)}) ?? null`,
  );
}

/** How many elements match `selector`. */
export function count(driver: PageDriver, selector: string): Promise<number> {
  return driver.evaluate<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
}

/**
 * Types `value` into a React-controlled input: sets it through the native setter (React tracks
 * the last value it rendered) and dispatches `input`.
 */
export async function fill(driver: PageDriver, selector: string, value: string): Promise<void> {
  const filled = await driver.evaluate<boolean>(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!(input instanceof HTMLInputElement)) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  if (!filled) {
    throw new Error(`no input matches ${selector}`);
  }
}

/** Submits the form that holds the first element matching `selector`. */
export async function submitForm(driver: PageDriver, selector: string): Promise<void> {
  const submitted = await driver.evaluate<boolean>(`(() => {
    const form = document.querySelector(${JSON.stringify(selector)})?.closest('form');
    if (!form) return false;
    form.requestSubmit();
    return true;
  })()`);
  if (!submitted) {
    throw new Error(`no form holds ${selector}`);
  }
}

/** Leaves the first-run screen with "Set up later" when it replaced the shell at start. */
export async function enterShell(driver: PageDriver): Promise<void> {
  const shown = await waitFor(
    'the app shell or the first-run screen',
    async () => {
      if ((await driver.text(byTestId('first-run'))) !== null) return 'first-run';
      if ((await driver.text(byTestId('nav-dashboard'))) !== null) return 'shell';
      return null;
    },
    (value) => value !== null,
    90_000,
  );
  if (shown === 'first-run') {
    await waitForText(driver, 'Set up later', byTestId('first-run-later'));
    await driver.click(byTestId('first-run-later'));
    await waitForText(driver, 'the app shell', byTestId('nav-dashboard'));
  }
}

/** The headless-shell build the pinned Playwright needs, read from its own `browsers.json`. */
function pinnedHeadlessShell(): string {
  const fromCore = createRequire(join(repoRoot, 'packages', 'core', 'package.json'));
  const fromPlaywright = createRequire(fromCore.resolve('playwright/package.json'));
  const browsers = JSON.parse(
    readFileSync(
      join(dirname(fromPlaywright.resolve('playwright-core/package.json')), 'browsers.json'),
      'utf8',
    ),
  ) as { browsers: { name: string; revision: string }[] };
  const entry = browsers.browsers.find((browser) => browser.name === 'chromium-headless-shell');
  if (entry === undefined) {
    throw new Error('playwright-core lists no chromium-headless-shell build');
  }
  return `chromium_headless_shell-${entry.revision}`;
}

/** Playwright's browser cache: `PLAYWRIGHT_BROWSERS_PATH`, else its per-platform default. */
function playwrightCache(): string {
  const override = process.env['PLAYWRIGHT_BROWSERS_PATH']?.trim();
  if (override !== undefined && override !== '' && override !== '0') {
    return override;
  }
  if (process.platform === 'win32') {
    return join(
      process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'),
      'ms-playwright',
    );
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  }
  return join(process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'), 'ms-playwright');
}

/**
 * Makes the pinned Chromium appear in the app's data directory without a download: links the
 * build from Playwright's cache (`playwright install chromium`) into `<dataDir>/browsers`. On
 * Windows a junction needs no privilege. Returns a function that removes the link only, never
 * the cache it points to.
 */
export function provideBrowser(dataDir: string): () => void {
  const build = pinnedHeadlessShell();
  const source = join(playwrightCache(), build);
  if (!existsSync(join(source, 'INSTALLATION_COMPLETE'))) {
    throw new Error(
      `${source} is not installed: run \`pnpm --filter @verdict/core exec playwright install chromium\``,
    );
  }
  const browsers = join(dataDir, 'browsers');
  mkdirSync(browsers, { recursive: true });
  const link = join(browsers, build);
  symlinkSync(source, link, process.platform === 'win32' ? 'junction' : 'dir');
  return () => {
    // Unlinks the junction or symlink itself; a recursive removal must never walk into it.
    if (existsSync(link)) {
      unlinkSync(link);
    }
  };
}

export interface Fixture {
  url: string;
  stop(): Promise<void>;
}

/**
 * Starts `fixtures/probe-app` on a free loopback port with the host Node (the app under test in
 * attach mode). It needs no install or build step.
 */
export async function startProbeApp(): Promise<Fixture> {
  const port = await freePort();
  const child: ChildProcess = spawn(
    process.execPath,
    [join(repoRoot, 'fixtures', 'probe-app', 'server.mjs')],
    {
      env: { ...process.env, PORT: String(port) },
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  const url = `http://127.0.0.1:${String(port)}/`;
  await waitFor(
    `the fixture at ${url}`,
    async () => (await fetch(url)).ok,
    (ok) => ok,
    30_000,
  );
  return { url, stop: () => stopProcess(child) };
}

/** Removes a temporary folder (retries: Windows may still hold a handle for a moment). */
export function removeDir(dir: string | undefined): void {
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
