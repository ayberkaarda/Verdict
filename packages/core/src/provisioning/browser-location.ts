// Where the Chromium of the pinned Playwright lives (SPEC §1.2): in the app data directory, or in
// a pre-provisioned `PLAYWRIGHT_BROWSERS_PATH` that Verdict uses as is and never downloads into.
// Every Chromium launch in core asks `appDataChromiumExecutable()` for the app data install.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';

/** Playwright writes this file into a browser folder once its download is complete. */
export const INSTALL_MARKER = 'INSTALLATION_COMPLETE';

/** The browser runs use: Playwright launches headless Chromium from its headless shell build. */
const BROWSER_NAME = 'chromium-headless-shell';

export interface PinnedChromium {
  /** Playwright's build number of the headless shell (`1255`). */
  readonly revision: string;
  /** The Chromium version that build is (`159.0.8154.6`). */
  readonly version: string;
  /** The folder of the `playwright-core` the pinned `playwright` uses (its installer lives here). */
  readonly coreDir: string;
}

interface BrowsersJson {
  readonly browsers: readonly {
    readonly name: string;
    readonly revision: string;
    readonly browserVersion?: string;
  }[];
}

let pinned: PinnedChromium | undefined;

/** The headless Chromium build the pinned Playwright needs, from its own `browsers.json`. */
export function pinnedChromium(): PinnedChromium {
  if (pinned !== undefined) return pinned;
  const require = createRequire(import.meta.url);
  const fromPlaywright = createRequire(require.resolve('playwright/package.json'));
  const coreDir = path.dirname(fromPlaywright.resolve('playwright-core/package.json'));
  const json = JSON.parse(
    readFileSync(path.join(coreDir, 'browsers.json'), 'utf8'),
  ) as BrowsersJson;
  const entry = json.browsers.find((browser) => browser.name === BROWSER_NAME);
  if (entry?.browserVersion === undefined) {
    throw new Error(`playwright-core lists no ${BROWSER_NAME} build`);
  }
  pinned = { revision: entry.revision, version: entry.browserVersion, coreDir };
  return pinned;
}

/** The headless shell's executable inside its build folder, as Playwright lays it out. */
export function shellExecutableSegments(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): readonly string[] | undefined {
  if (platform === 'win32') return ['chrome-headless-shell-win64', 'chrome-headless-shell.exe'];
  if (platform === 'linux') {
    if (arch === 'x64') return ['chrome-headless-shell-linux64', 'chrome-headless-shell'];
    if (arch === 'arm64') return ['chrome-headless-shell-linux-arm64', 'chrome-headless-shell'];
    return undefined;
  }
  if (platform === 'darwin') {
    const folder =
      arch === 'arm64' ? 'chrome-headless-shell-mac-arm64' : 'chrome-headless-shell-mac-x64';
    return [folder, 'chrome-headless-shell'];
  }
  return undefined;
}

export interface BrowserLocation {
  /** `app_data`: Verdict's own folder; `env`: `PLAYWRIGHT_BROWSERS_PATH`, never written to. */
  readonly location: 'app_data' | 'env';
  /** The browsers folder (Playwright's registry directory). */
  readonly root: string;
  /** The folder of the pinned build inside `root`. */
  readonly buildDir: string;
  /** The executable inside `buildDir`; undefined on a platform Playwright has no build for. */
  readonly executablePath: string | undefined;
  readonly expectedVersion: string;
}

/** The value of `PLAYWRIGHT_BROWSERS_PATH`, when it is set to something. */
export function browsersPathOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env['PLAYWRIGHT_BROWSERS_PATH']?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** The app data install's browsers folder: `<appDataDir>/browsers`. */
export function appDataBrowsersDir(appDataDir: string): string {
  return path.join(appDataDir, 'browsers');
}

export function resolveBrowserLocation(options: {
  readonly appDataDir: string;
  readonly env?: NodeJS.ProcessEnv;
}): BrowserLocation {
  const chromium = pinnedChromium();
  const override = browsersPathOverride(options.env);
  let location: BrowserLocation['location'] = 'app_data';
  let root = appDataBrowsersDir(options.appDataDir);
  if (override !== undefined) {
    location = 'env';
    // Playwright's own meaning of `0`: next to the package.
    root =
      override === '0' ? path.join(chromium.coreDir, '.local-browsers') : path.resolve(override);
  }
  const buildDir = path.join(root, `${BROWSER_NAME.replaceAll('-', '_')}-${chromium.revision}`);
  const segments = shellExecutableSegments();
  return {
    location,
    root,
    buildDir,
    executablePath: segments === undefined ? undefined : path.join(buildDir, ...segments),
    expectedVersion: chromium.version,
  };
}

/** The pinned build is complete: Playwright's marker and the executable are both there. */
export function isBrowserInstalled(location: BrowserLocation): boolean {
  if (location.executablePath === undefined) return false;
  try {
    return (
      existsSync(path.join(location.buildDir, INSTALL_MARKER)) &&
      statSync(location.executablePath).isFile()
    );
  } catch {
    return false;
  }
}

let appDataDir: string | undefined;

/**
 * Sets the app data directory whose browser install every Chromium launch in core uses
 * (the engine does this at start). `undefined` forgets it.
 */
export function useAppDataBrowsers(dir: string | undefined): void {
  appDataDir = dir;
}

/**
 * The executable of the complete app data install, or undefined: with `PLAYWRIGHT_BROWSERS_PATH`
 * set Playwright uses that folder by itself, and without an app data install Playwright's default
 * location applies (developer machines, CI).
 */
export function appDataChromiumExecutable(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (appDataDir === undefined || browsersPathOverride(env) !== undefined) return undefined;
  const location = resolveBrowserLocation({ appDataDir, env });
  return isBrowserInstalled(location) ? location.executablePath : undefined;
}

function isAtOrBelow(child: string, root: string): boolean {
  const relative = path.relative(root, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * The app data directory lies in a project: at or below a known workspace, or in a Git
 * repository (a `.git` entry in it or a parent below the home folder). A browser build found
 * there could have been planted by the project, so it is never launched and never installed.
 */
export function appDataDirInsideProject(
  appDataDir: string,
  knownRoots: readonly string[],
  home: string = homedir(),
): boolean {
  const dir = path.resolve(appDataDir);
  const fold = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  if (knownRoots.some((root) => isAtOrBelow(fold(dir), fold(path.resolve(root))))) return true;
  const homeDir = home === '' ? undefined : fold(path.resolve(home));
  for (let current = dir; ; current = path.dirname(current)) {
    // The home folder itself may be a dotfiles repository; it and its parents are not checked.
    if (homeDir !== undefined && isAtOrBelow(homeDir, fold(current))) return false;
    if (existsSync(path.join(current, '.git'))) return true;
    if (path.dirname(current) === current) return false;
  }
}
