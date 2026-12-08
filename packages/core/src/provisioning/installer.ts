// The browser download itself (SPEC §1.2, §11.3): Playwright's own installer for the pinned
// version, run on the engine's Node with its registry pointed at the app data browsers folder.
// It contacts only Playwright's browser CDN; host overrides that could redirect it are dropped.

import { execFile, spawn } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { taskkillExe } from '../process/process-table.js';
import { pinnedChromium } from './browser-location.js';

export type InstallerPhase = 'resolving' | 'downloading' | 'extracting';

export interface InstallerProgress {
  readonly phase: InstallerPhase;
  /** Bytes received so far (all files of this download). */
  readonly bytes: number;
  /** Size of the download so far as known; null until known. */
  readonly total: number | null;
}

export interface BrowserInstallerRun {
  /** Playwright's registry folder: the build is written here. */
  readonly browsersDir: string;
  /** An empty folder for temporary files; removed afterwards. */
  readonly stagingDir: string;
  /** Aborting stops the download; the run then rejects. */
  readonly signal: AbortSignal;
  readonly report: (progress: InstallerProgress) => void;
}

/** Downloads and unpacks the pinned headless Chromium; rejects on failure or abort. */
export type BrowserInstaller = (run: BrowserInstallerRun) => Promise<void>;

export class BrowserInstallError extends Error {
  override readonly name = 'BrowserInstallError';
}

const POLL_MS = 250;
const PROGRESS_LINE = /\|\s*(\d{1,3})% of ([\d.]+) MiB/;

/**
 * Settings that could route the download elsewhere or weaken its TLS checks: proxies (SPEC §11.3
 * names only the CDN as the destination), certificate overrides and injected Node module paths.
 */
const REDIRECTING_ENV = [
  /_PROXY$/,
  /^NPM_CONFIG_/,
  /^NODE_TLS_REJECT_UNAUTHORIZED$/,
  /^NODE_EXTRA_CA_CERTS$/,
  /^SSL_CERT_(?:FILE|DIR)$/,
  /^NODE_PATH$/,
  /^ELECTRON_RUN_AS_NODE$/,
];

/**
 * The installer's environment: the host's, minus every Playwright download override (another
 * host, a test CDN), proxy and TLS overrides and injected Node options, with the registry and
 * temporary folders set.
 */
export function installerEnv(
  env: NodeJS.ProcessEnv,
  browsersDir: string,
  stagingDir: string,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('PLAYWRIGHT_') || upper.startsWith('PW_')) continue;
    if (REDIRECTING_ENV.some((pattern) => pattern.test(upper))) continue;
    if (upper === 'NODE_OPTIONS' || upper === 'TMP' || upper === 'TEMP' || upper === 'TMPDIR') {
      continue;
    }
    result[key] = value;
  }
  result['PLAYWRIGHT_BROWSERS_PATH'] = browsersDir;
  // The archive is written to the OS temp folder; keep it in the staging folder instead, so its
  // size shows the download's progress and a cancel removes it.
  result['TMP'] = stagingDir;
  result['TEMP'] = stagingDir;
  result['TMPDIR'] = stagingDir;
  return result;
}

/** Bytes of every archive Playwright is writing under the staging folder. */
async function stagedBytes(stagingDir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(stagingDir, { withFileTypes: true, recursive: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      total += (await stat(path.join(entry.parentPath, entry.name))).size;
    } catch {
      // Removed between listing and reading.
    }
  }
  return total;
}

/** How long a cancel waits for the installer to exit before giving up on it. */
const KILL_TIMEOUT_MS = 5_000;

/** Kills the installer's process tree; `fallback` runs when the tree kill cannot be started. */
function killTree(
  pid: number,
  platform: NodeJS.Platform,
  taskkill: string,
  fallback: () => void,
): void {
  if (platform === 'win32') {
    execFile(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, (error) => {
      // A non-zero exit (part of the tree already gone) has a numeric code; a spawn failure
      // (taskkill missing or blocked) has a string one: then kill at least the direct child.
      if (error !== null && typeof error.code === 'string') fallback();
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    fallback();
  }
}

export interface PlaywrightInstallerOptions {
  /** The environment the installer starts from. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** The Node that runs the installer. Default: the engine's own (`process.execPath`). */
  readonly nodePath?: string;
  /** Default: the pinned `playwright-core` CLI (tests pass a stand-in). */
  readonly cliPath?: string;
  readonly platform?: NodeJS.Platform;
  /** Windows: the `taskkill.exe` that stops the tree. Default: the one in `%SystemRoot%`. */
  readonly taskkillPath?: string;
  /** How long a cancel waits for the installer to exit. Default 5 s. */
  readonly killTimeoutMs?: number;
}

/**
 * Playwright's `install --only-shell chromium` for the pinned version. Progress: the size of the
 * archive being written (polled), with the size the installer announces as the total; when an
 * archive reaches 100 % it is being unpacked. Later archives add their size to the total once
 * announced; the provisioning service keeps the share it shows from dropping.
 */
export function playwrightInstaller(options: PlaywrightInstallerOptions = {}): BrowserInstaller {
  const platform = options.platform ?? process.platform;
  return ({ browsersDir, stagingDir, signal, report }) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new BrowserInstallError('cancelled'));
        return;
      }
      const cli = options.cliPath ?? path.join(pinnedChromium().coreDir, 'cli.js');
      const child = spawn(
        options.nodePath ?? process.execPath,
        [cli, 'install', '--only-shell', 'chromium'],
        {
          cwd: stagingDir,
          env: installerEnv(options.env ?? process.env, browsersDir, stagingDir),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // POSIX: its own process group, so a cancel reaches the download worker it forks.
          detached: platform !== 'win32',
        },
      );
      let phase: InstallerPhase = 'resolving';
      // Bytes and sizes of the archives already finished, and of the current one.
      let doneBytes = 0;
      let doneTotal = 0;
      let currentTotal: number | null = null;
      let currentBytes = 0;
      let lastError = '';
      const emit = (): void => {
        // Between archives the finished ones keep the total known (no indeterminate gap).
        const total =
          currentTotal === null ? (doneTotal > 0 ? doneTotal : null) : doneTotal + currentTotal;
        report({ phase, bytes: doneBytes + currentBytes, total });
      };
      const poll = setInterval(() => {
        if (phase !== 'downloading') return;
        void stagedBytes(stagingDir).then((bytes) => {
          if (phase !== 'downloading') return;
          currentBytes = currentTotal === null ? bytes : Math.min(bytes, currentTotal);
          emit();
        });
      }, POLL_MS);
      const onLine = (line: string): void => {
        if (line.startsWith('Downloading ')) {
          if (phase === 'extracting' || currentTotal !== null) {
            doneBytes += currentTotal ?? currentBytes;
            doneTotal += currentTotal ?? currentBytes;
          }
          phase = 'downloading';
          currentBytes = 0;
          currentTotal = null;
          emit();
          return;
        }
        const progress = PROGRESS_LINE.exec(line);
        if (progress !== null) {
          // MiB with one decimal: round up so the received bytes never exceed it.
          currentTotal = Math.ceil((Number(progress[2]) + 0.05) * 1024 * 1024);
          if (Number(progress[1]) >= 100 && phase === 'downloading') {
            phase = 'extracting';
            currentBytes = currentTotal;
          }
          emit();
          return;
        }
        if (/error|failed/i.test(line)) lastError = line.trim();
      };
      createInterface({ input: child.stdout }).on('line', onLine);
      createInterface({ input: child.stderr }).on('line', (line) => {
        if (line.trim() !== '') lastError = line.trim();
      });
      let settled = false;
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error: Error | null): void => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        if (abortTimer !== undefined) clearTimeout(abortTimer);
        signal.removeEventListener('abort', onAbort);
        if (error === null) resolve();
        else reject(error);
      };
      const killChild = (): void => {
        child.kill('SIGKILL');
      };
      function onAbort(): void {
        if (child.pid === undefined) killChild();
        else {
          killTree(child.pid, platform, options.taskkillPath ?? taskkillExe(), killChild);
        }
        // A cancel never waits forever: if the installer has not exited by then, kill the
        // direct child and settle as cancelled.
        abortTimer = setTimeout(() => {
          killChild();
          finish(new BrowserInstallError('cancelled'));
        }, options.killTimeoutMs ?? KILL_TIMEOUT_MS);
      }
      signal.addEventListener('abort', onAbort, { once: true });
      child.once('error', (error) => {
        finish(new BrowserInstallError(`the installer could not start: ${error.message}`));
      });
      child.once('close', (code) => {
        if (signal.aborted) finish(new BrowserInstallError('cancelled'));
        else if (code === 0) finish(null);
        else {
          const detail = lastError === '' ? '' : `: ${lastError.slice(0, 200)}`;
          finish(
            new BrowserInstallError(`the installer exited with code ${String(code)}${detail}`),
          );
        }
      });
      report({ phase, bytes: 0, total: null });
    });
}
