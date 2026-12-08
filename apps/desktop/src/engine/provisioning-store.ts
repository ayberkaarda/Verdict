import { useStore } from 'zustand';
import { type StoreApi, createStore } from 'zustand/vanilla';
import { errorMessage } from '../app/backend';
import type {
  BrowserDownloadPhase,
  ProvisioningProgressParams,
  ProvisioningStatus,
  SystemBackend,
} from './system-backend';

/**
 * The browser download as the first-run screen shows it. `starting`: the install call is in
 * flight; the engine's phases follow by event. `cancelled` and `failed` left nothing behind.
 */
export type DownloadPhase = 'idle' | 'starting' | BrowserDownloadPhase;

export interface DownloadState {
  phase: DownloadPhase;
  downloadId: string | null;
  bytes: number;
  total: number | null;
  /** Why the download failed or could not start (already redacted by the engine). */
  message: string | null;
  /** `env_managed`: the browser comes from `PLAYWRIGHT_BROWSERS_PATH`; retrying cannot help. */
  refusal: 'env_managed' | 'not_writable' | null;
  /** First progress sample of this download, for the rate. */
  firstAt: number | null;
  firstBytes: number;
  lastAt: number | null;
}

/** Whether the first-run screen is on screen. `pending`: decided by the first status. */
export type SetupScreen = 'pending' | 'open' | 'closed';

export interface ProvisioningState {
  check: 'idle' | 'checking' | 'ready' | 'error';
  status: ProvisioningStatus | null;
  error: string | null;
  download: DownloadState;
  setup: SetupScreen;
  /** A cancel request is in flight. */
  cancelling: boolean;
  /** Detects host tools and the browser again. */
  refresh: () => Promise<void>;
  /** Starts the Chromium download: only ever on the user's click. */
  startDownload: () => Promise<void>;
  cancelDownload: () => Promise<void>;
  receive: (progress: ProvisioningProgressParams, now: number) => void;
  /** Opens the first-run screen again (from the Dashboard's "This computer" panel). */
  openSetup: () => void;
  /**
   * Leaves the first-run screen. `remember`: a missing host tool no longer opens it at start
   * (a missing browser always does).
   */
  closeSetup: (remember: boolean) => void;
}

/** localStorage key: the user continued past missing host tools. */
export const SETUP_DISMISSED_KEY = 'verdict.setup.toolsDismissed';

const IDLE: DownloadState = {
  phase: 'idle',
  downloadId: null,
  bytes: 0,
  total: null,
  message: null,
  refusal: null,
  firstAt: null,
  firstBytes: 0,
  lastAt: null,
};

/** A download the engine is working on: progress can still arrive and Cancel applies. */
export function downloadActive(phase: DownloadPhase): boolean {
  return (
    phase === 'starting' ||
    phase === 'resolving' ||
    phase === 'downloading' ||
    phase === 'extracting' ||
    phase === 'verifying'
  );
}

/** Whether Node.js was found outside any project folder. */
export function nodeFound(status: ProvisioningStatus): boolean {
  return status.tools.some((tool) => tool.name === 'node' && tool.found);
}

/**
 * Why the first-run screen opens at start, or `null`: the test browser is missing (always), or
 * a host tool for managed launch is missing and the user has not continued past that before.
 */
export function firstRunReason(
  status: ProvisioningStatus,
  toolsDismissed: boolean,
): 'browser' | 'tools' | null {
  if (status.browser.state !== 'installed') {
    return 'browser';
  }
  if (!status.managedLaunch && !toolsDismissed) {
    return 'tools';
  }
  return null;
}

/**
 * Applies one progress event. Events of another download are ignored, and nothing moves a
 * finished, failed or cancelled download back.
 */
export function applyProgress(
  download: DownloadState,
  progress: ProvisioningProgressParams,
  now: number,
): DownloadState {
  if (
    !downloadActive(download.phase) ||
    (download.downloadId !== null && progress.downloadId !== download.downloadId)
  ) {
    return download;
  }
  const first = download.firstAt === null && progress.phase === 'downloading';
  return {
    ...download,
    phase: progress.phase,
    downloadId: progress.downloadId,
    bytes: progress.bytes,
    total: progress.total ?? download.total,
    message: progress.phase === 'failed' ? (progress.message ?? null) : null,
    firstAt: first ? now : download.firstAt,
    firstBytes: first ? progress.bytes : download.firstBytes,
    lastAt: now,
  };
}

interface Options {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  now?: () => number;
}

export function createProvisioningStore(
  backend: SystemBackend,
  options: Options = {},
): StoreApi<ProvisioningState> {
  const now = options.now ?? Date.now;
  const toolsDismissed = (): boolean => {
    try {
      return options.storage?.getItem(SETUP_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  };

  // Events seen while the install call is in flight: their download is unknown until the reply.
  let early: ProvisioningProgressParams[] = [];
  let settleSeq = 0;

  /** After a finished download the follow-up status must agree, or the download failed. */
  const verifyDone = async (): Promise<void> => {
    const seq = ++settleSeq;
    await store.getState().refresh();
    const { status, download, check } = store.getState();
    if (seq !== settleSeq || download.phase !== 'done' || check !== 'ready') {
      return;
    }
    if (status !== null && status.browser.state !== 'installed') {
      store.setState({
        download: {
          ...download,
          phase: 'failed',
          message: 'The browser is still not installed after the download.',
        },
      });
    }
  };

  const store = createStore<ProvisioningState>()((set, get) => ({
    check: 'idle',
    status: null,
    error: null,
    download: IDLE,
    setup: 'pending',
    cancelling: false,
    async refresh() {
      set({ check: 'checking', error: null });
      try {
        const status = await backend.provisioningStatus();
        set((state) => {
          const resumed =
            status.browser.state === 'downloading' &&
            status.browser.downloadId !== null &&
            !downloadActive(state.download.phase)
              ? {
                  download: {
                    ...IDLE,
                    phase: 'downloading' as const,
                    downloadId: status.browser.downloadId,
                  },
                }
              : {};
          const setup: SetupScreen =
            state.setup === 'pending'
              ? firstRunReason(status, toolsDismissed()) === null
                ? 'closed'
                : 'open'
              : state.setup;
          return { check: 'ready', status, setup, ...resumed };
        });
      } catch (error) {
        // Without a status the app opens as before: only an `open` setup replaces it, and the
        // next successful check (the engine came up) still decides.
        set({ check: 'error', error: errorMessage(error) });
      }
    },
    async startDownload() {
      if (downloadActive(get().download.phase)) {
        return;
      }
      early = [];
      set({ download: { ...IDLE, phase: 'starting' } });
      try {
        const result = await backend.installBrowser();
        if (!result.ok) {
          set({
            download: { ...IDLE, phase: 'failed', message: result.message, refusal: result.code },
          });
          return;
        }
        if (result.alreadyInstalled || result.downloadId === null) {
          set({ download: { ...IDLE, phase: 'done' } });
          await verifyDone();
          return;
        }
        const id = result.downloadId;
        const mine = early.filter((event) => event.downloadId === id);
        early = [];
        set((state) => ({ download: { ...state.download, phase: 'resolving', downloadId: id } }));
        for (const event of mine) {
          get().receive(event, now());
        }
      } catch (error) {
        set({ download: { ...IDLE, phase: 'failed', message: errorMessage(error) } });
      }
    },
    async cancelDownload() {
      const { download } = get();
      if (!downloadActive(download.phase) || download.downloadId === null) {
        return;
      }
      if (get().cancelling) {
        return;
      }
      set({ cancelling: true });
      try {
        const cancelled = await backend.cancelBrowser(download.downloadId);
        set((state) =>
          cancelled &&
          state.download.downloadId === download.downloadId &&
          downloadActive(state.download.phase)
            ? { download: { ...IDLE, phase: 'cancelled' } }
            : state,
        );
      } catch (error) {
        set((state) =>
          state.download.downloadId === download.downloadId && downloadActive(state.download.phase)
            ? { download: { ...state.download, message: errorMessage(error) } }
            : state,
        );
      } finally {
        set({ cancelling: false });
      }
    },
    receive(progress, at) {
      const before = get().download;
      if (before.phase === 'starting' && before.downloadId === null) {
        early.push(progress);
        return;
      }
      const next = applyProgress(before, progress, at);
      if (next === before) {
        return;
      }
      set({ download: next });
      if (progress.phase === 'done') {
        void verifyDone();
      }
    },
    openSetup() {
      set({ setup: 'open' });
    },
    closeSetup(remember) {
      if (remember) {
        try {
          options.storage?.setItem(SETUP_DISMISSED_KEY, '1');
        } catch {
          // Storage unavailable: the choice holds for this session only.
        }
      }
      set({ setup: 'closed' });
    },
  }));

  backend.onProvisioningProgress((progress) => {
    store.getState().receive(progress, now());
  });
  return store;
}

let appStore: StoreApi<ProvisioningState> | undefined;

export function installProvisioningStore(store: StoreApi<ProvisioningState>): void {
  appStore = store;
}

/** Stands in when no engine is wired (static renders): nothing is known, nothing is asked. */
const INERT_BACKEND: SystemBackend = {
  kind: 'demo',
  provisioningStatus: () => Promise.reject(new Error('No engine')),
  installBrowser: () => Promise.reject(new Error('No engine')),
  cancelBrowser: () => Promise.resolve(false),
  onProvisioningProgress: () => () => undefined,
  listConsentHistory: () => Promise.resolve({ entries: [], nextCursor: null }),
  shareRun: () => Promise.reject(new Error('No engine')),
  shareFolder: () => Promise.resolve(null),
};
let inertStore: StoreApi<ProvisioningState> | undefined;

/** The installed store; without one, an inert store whose status stays unknown. */
export function provisioningStore(): StoreApi<ProvisioningState> {
  if (appStore === undefined) {
    inertStore ??= createProvisioningStore(INERT_BACKEND);
    return inertStore;
  }
  return appStore;
}

export function useProvisioning<T>(selector: (state: ProvisioningState) => T): T {
  return useStore(provisioningStore(), selector);
}
