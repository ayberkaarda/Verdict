// First-run provisioning (SPEC §1.2): the prerequisite check, the single browser download with
// throttled progress and cancel, and the Node check that refuses a managed launch.

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
  BrowserDownloadPhase,
  BrowserInstallResult,
  ProvisioningProgressParams,
  ProvisioningStatus,
} from '@verdict/shared';
import {
  INSTALL_MARKER,
  appDataBrowsersDir,
  isBrowserInstalled,
  resolveBrowserLocation,
} from './browser-location.js';
import {
  detectHostTools,
  findHostTool,
  managedLaunchPossible,
  type ReadToolVersion,
} from './host-tools.js';
import { playwrightInstaller, type BrowserInstaller, type InstallerProgress } from './installer.js';

const DEFAULT_PROGRESS_INTERVAL_MS = 250;
const MESSAGE_LIMIT = 300;

export interface ProvisioningServiceOptions {
  /** The app data directory; the browser goes to `<appDataDir>/browsers`. */
  readonly appDataDir: string;
  /** `PATH`, `PATHEXT` and `PLAYWRIGHT_BROWSERS_PATH`. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Receives every progress notification (`engine.provisioning.progress`). */
  readonly onProgress?: (progress: ProvisioningProgressParams) => void;
  /** Project folders known to the engine (trusted workspaces); never searched for tools. */
  readonly workspaceRoots?: () => readonly string[] | Promise<readonly string[]>;
  /** Further folders never searched, such as the folder of the Node bundled with the app. */
  readonly excludeDirs?: readonly string[];
  /** Default: Playwright's own installer for the pinned version. */
  readonly installer?: BrowserInstaller;
  readonly readVersion?: ReadToolVersion;
  readonly now?: () => number;
  readonly newId?: () => string;
  /** Minimum time between two `downloading` notifications. Default 250 ms. */
  readonly progressIntervalMs?: number;
}

interface ActiveDownload {
  readonly id: string;
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

type TerminalPhase = Extract<BrowserDownloadPhase, 'done' | 'failed' | 'cancelled'>;

/** Absolute paths and the home folder are left out of a failure message the UI shows. */
function shortMessage(error: unknown): string {
  let text = error instanceof Error ? error.message : String(error);
  const home = homedir();
  if (home !== '') text = text.split(home).join('~');
  return text.replace(/\s+/g, ' ').trim().slice(0, MESSAGE_LIMIT) || 'the download failed';
}

export class ProvisioningService {
  readonly #options: ProvisioningServiceOptions;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #interval: number;
  #active: ActiveDownload | undefined;

  constructor(options: ProvisioningServiceOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? randomUUID;
    this.#interval = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  }

  get #env(): NodeJS.ProcessEnv {
    return this.#options.env ?? process.env;
  }

  async #excludeRoots(extra: readonly string[]): Promise<string[]> {
    const known = (await this.#options.workspaceRoots?.()) ?? [];
    return [...extra, ...known, ...(this.#options.excludeDirs ?? [])];
  }

  #location() {
    return resolveBrowserLocation({ appDataDir: this.#options.appDataDir, env: this.#env });
  }

  /** Host tools and the browser, detected afresh; contacts nothing. */
  async status(): Promise<ProvisioningStatus> {
    const tools = await detectHostTools({
      env: this.#env,
      ...(this.#options.platform === undefined ? {} : { platform: this.#options.platform }),
      excludeRoots: await this.#excludeRoots([]),
      ...(this.#options.readVersion === undefined
        ? {}
        : { readVersion: this.#options.readVersion }),
    });
    const location = this.#location();
    const downloading = this.#active !== undefined && location.location === 'app_data';
    const installed = !downloading && isBrowserInstalled(location);
    return {
      tools,
      browser: {
        state: downloading ? 'downloading' : installed ? 'installed' : 'missing',
        location: location.location,
        expectedVersion: location.expectedVersion,
        installedVersion: installed ? location.expectedVersion : null,
        downloadId: downloading ? (this.#active?.id ?? null) : null,
      },
      managedLaunch: managedLaunchPossible(tools),
      checkedAt: this.#now(),
    };
  }

  /**
   * Node is on the host PATH outside `projectRoot` and every known workspace (a managed launch
   * is refused with `node_missing` otherwise). Reads the file system only.
   */
  async nodeAvailable(projectRoot?: string): Promise<boolean> {
    const found = await findHostTool('node', {
      env: this.#env,
      ...(this.#options.platform === undefined ? {} : { platform: this.#options.platform }),
      excludeRoots: await this.#excludeRoots(projectRoot === undefined ? [] : [projectRoot]),
    });
    return found !== null;
  }

  /** Starts the download and returns at once; while one runs, returns its id. */
  async install(): Promise<BrowserInstallResult> {
    const location = this.#location();
    if (location.location === 'env') {
      return {
        ok: false,
        code: 'env_managed',
        message:
          'PLAYWRIGHT_BROWSERS_PATH points to a pre-provisioned browser; Verdict uses it as is and does not download into it',
      };
    }
    if (this.#active !== undefined) {
      return { ok: true, downloadId: this.#active.id, alreadyInstalled: false };
    }
    if (isBrowserInstalled(location)) return { ok: true, downloadId: null, alreadyInstalled: true };
    try {
      await mkdir(location.root, { recursive: true });
      await access(location.root, constants.W_OK);
    } catch {
      return {
        ok: false,
        code: 'not_writable',
        message: 'the app data directory cannot be written; check its permissions and free space',
      };
    }
    // A second call may have started one while this one checked the folder.
    const started = this.#running();
    if (started !== undefined) {
      return { ok: true, downloadId: started.id, alreadyInstalled: false };
    }
    const id = this.#newId();
    const controller = new AbortController();
    const active: ActiveDownload = {
      id,
      controller,
      done: this.#run(id, controller.signal).finally(() => {
        if (this.#active?.id === id) this.#active = undefined;
      }),
    };
    this.#active = active;
    return { ok: true, downloadId: id, alreadyInstalled: false };
  }

  #running(): ActiveDownload | undefined {
    return this.#active;
  }

  /** Stops the download and removes its partial files; `false` when it is unknown or finished. */
  async cancel(downloadId: string): Promise<{ cancelled: boolean }> {
    const active = this.#active;
    if (active?.id !== downloadId || active.controller.signal.aborted) return { cancelled: false };
    active.controller.abort();
    await active.done;
    return { cancelled: true };
  }

  /** Resolves once no download is running (engine shutdown, tests). */
  async settled(): Promise<void> {
    await this.#active?.done;
  }

  /** Stops a running download (engine shutdown). */
  async close(): Promise<void> {
    this.#active?.controller.abort();
    await this.settled();
  }

  async #run(id: string, signal: AbortSignal): Promise<void> {
    const browsersDir = appDataBrowsersDir(this.#options.appDataDir);
    const emitter = this.#progressEmitter(id);
    let stagingDir: string | undefined;
    let terminal: TerminalPhase = 'failed';
    let message: string | undefined;
    try {
      stagingDir = await mkdtemp(path.join(this.#options.appDataDir, 'browser-download-'));
      const installer = this.#options.installer ?? playwrightInstaller({ env: this.#env });
      await installer({ browsersDir, stagingDir, signal, report: emitter.report });
      if (signal.aborted) {
        terminal = 'cancelled';
      } else {
        emitter.phase('verifying');
        if (isBrowserInstalled(this.#location())) terminal = 'done';
        else message = 'the downloaded browser is incomplete';
      }
    } catch (error) {
      if (signal.aborted) terminal = 'cancelled';
      else message = shortMessage(error);
    } finally {
      if (stagingDir !== undefined) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
      // Nothing partial is ever used: builds without Playwright's completion marker go.
      if (terminal !== 'done') await removeIncompleteBuilds(browsersDir);
      emitter.finish(terminal, message);
    }
  }

  #progressEmitter(id: string) {
    const send = this.#options.onProgress ?? (() => undefined);
    let bytes = 0;
    let total: number | null = null;
    /** The largest `bytes / total` sent so far. */
    let shownShare = 0;
    let lastPhase: BrowserDownloadPhase | undefined;
    let lastAt = Number.NEGATIVE_INFINITY;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const emit = (phase: BrowserDownloadPhase, extra?: string): void => {
      if (pending !== undefined) {
        clearTimeout(pending);
        pending = undefined;
      }
      lastPhase = phase;
      lastAt = this.#now();
      const shownTotal = total === null ? null : Math.max(total, bytes);
      // The share shown never drops: when the next archive starts, its size joins the total, and
      // the bytes are carried at the share already shown until the archive's own bytes catch up.
      let shownBytes = bytes;
      if (shownTotal !== null && shownTotal > 0) {
        shownBytes = Math.min(shownTotal, Math.max(bytes, Math.ceil(shownShare * shownTotal)));
        shownShare = shownBytes / shownTotal;
      }
      send({
        downloadId: id,
        phase,
        bytes: shownBytes,
        total: shownTotal,
        ...(extra === undefined ? {} : { message: extra }),
      });
    };
    return {
      report: (progress: InstallerProgress): void => {
        if (finished) return;
        bytes = Math.max(0, Math.floor(progress.bytes));
        total = progress.total === null ? null : Math.max(0, Math.floor(progress.total));
        // Phase changes go out at once; byte counts at most once per interval.
        if (progress.phase !== lastPhase || this.#now() - lastAt >= this.#interval) {
          emit(progress.phase);
          return;
        }
        pending ??= setTimeout(
          () => {
            pending = undefined;
            if (!finished) emit(progress.phase);
          },
          Math.max(0, this.#interval - (this.#now() - lastAt)),
        );
      },
      phase: (phase: BrowserDownloadPhase): void => {
        if (!finished) emit(phase);
      },
      finish: (phase: TerminalPhase, message: string | undefined): void => {
        if (finished) return;
        if (phase === 'done' && total === null) total = bytes;
        emit(phase, phase === 'failed' ? (message ?? 'the download failed') : undefined);
        finished = true;
      },
    };
  }
}

/** Removes every build folder in `browsersDir` that Playwright did not mark complete. */
async function removeIncompleteBuilds(browsersDir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(browsersDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // Build folders are `<name>-<revision>`; Playwright's own `.links` and lock stay.
    if (!entry.isDirectory() || !/^[a-z_]+-\d+$/.test(entry.name)) continue;
    const dir = path.join(browsersDir, entry.name);
    try {
      await access(path.join(dir, INSTALL_MARKER));
    } catch {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
