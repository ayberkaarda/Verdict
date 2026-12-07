import { useStore } from 'zustand';
import { type StoreApi, createStore } from 'zustand/vanilla';
import { errorMessage } from '../app/backend';
import { type ReportShareFile, type SystemBackend, systemBackend } from '../engine/system-backend';

/** localStorage key: the folder the last report was saved into. */
export const SHARE_DESTINATION_KEY = 'verdict.share.destination';

/** The four things the engine does, shown while it works (DESIGN.md "Share report"). */
export const SHARE_STEPS = [
  'Read the run from the database',
  'Redact every text field',
  'Write report.html',
  'Write report.json',
] as const;

export interface ShareRequest {
  runId: string;
  /** "#47". */
  runLabel: string;
  projectName: string | null;
}

export type ShareView = 'explain' | 'building' | 'done' | 'failed';

export interface ShareFailure {
  code: 'not_found' | 'invalid_destination' | 'write_failed' | 'call_failed';
  message: string;
}

export interface ShareState {
  open: boolean;
  request: ShareRequest | null;
  view: ShareView;
  /** The folder the report goes into (a new subfolder is created inside it). */
  destination: string | null;
  /** Index of the step shown as running while building. */
  step: number;
  result: { directory: string; files: ReportShareFile[] } | null;
  failure: ShareFailure | null;
  /** The last saved report, announced after the dialog closes. */
  toast: { directory: string; runLabel: string } | null;
  picking: boolean;
  openFor: (request: ShareRequest) => void;
  close: () => void;
  chooseFolder: () => Promise<boolean>;
  build: () => Promise<void>;
  dismissToast: () => void;
}

interface Options {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  /** Cadence of the step list while the engine works. */
  stepMs?: number;
}

/**
 * The Share report flow (SPEC §9.8): explain → building → done, or failed. The engine writes the
 * bundle in one call; the step list advances on a cadence and waits on the last step until the
 * engine replies. Building cannot be cancelled: the engine leaves nothing partial on failure.
 */
export function createShareStore(
  backend: () => SystemBackend,
  options: Options = {},
): StoreApi<ShareState> {
  const stepMs = options.stepMs ?? 650;
  const remembered = (): string | null => {
    try {
      const value = options.storage?.getItem(SHARE_DESTINATION_KEY) ?? null;
      return value === null || value === '' ? null : value;
    } catch {
      return null;
    }
  };
  let ticker: ReturnType<typeof setInterval> | undefined;
  const stopTicker = () => {
    if (ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };
  let generation = 0;

  return createStore<ShareState>()((set, get) => ({
    open: false,
    request: null,
    view: 'explain',
    destination: null,
    step: 0,
    result: null,
    failure: null,
    toast: null,
    picking: false,
    openFor(request) {
      generation += 1;
      stopTicker();
      set({
        open: true,
        request,
        view: 'explain',
        destination: get().destination ?? remembered(),
        step: 0,
        result: null,
        failure: null,
        toast: null,
      });
    },
    close() {
      const { view, result, request } = get();
      if (view === 'building') {
        return;
      }
      set({
        open: false,
        toast:
          view === 'done' && result !== null && request !== null
            ? { directory: result.directory, runLabel: request.runLabel }
            : null,
      });
    },
    async chooseFolder() {
      if (get().picking) {
        return false;
      }
      set({ picking: true });
      try {
        const path = await backend().pickFolder('Choose where to save the report');
        if (path === null) {
          return false;
        }
        try {
          options.storage?.setItem(SHARE_DESTINATION_KEY, path);
        } catch {
          // Storage unavailable: the folder holds for this session.
        }
        set({
          destination: path,
          failure: null,
          view: get().view === 'failed' ? 'explain' : get().view,
        });
        return true;
      } finally {
        set({ picking: false });
      }
    },
    async build() {
      const { request, view } = get();
      if (request === null || view === 'building') {
        return;
      }
      if (get().destination === null && !(await get().chooseFolder())) {
        return;
      }
      const destination = get().destination;
      if (destination === null) {
        return;
      }
      const mine = ++generation;
      set({ view: 'building', step: 0, failure: null, result: null });
      stopTicker();
      ticker = setInterval(() => {
        set((state) =>
          state.view === 'building' && state.step < SHARE_STEPS.length - 1
            ? { step: state.step + 1 }
            : state,
        );
      }, stepMs);
      try {
        const result = await backend().shareRun(request.runId, destination);
        if (mine !== generation) {
          return;
        }
        if (result.ok) {
          set({
            view: 'done',
            step: SHARE_STEPS.length,
            result: { directory: result.directory, files: result.files },
          });
        } else {
          set({ view: 'failed', failure: { code: result.code, message: result.message } });
        }
      } catch (error) {
        if (mine === generation) {
          set({ view: 'failed', failure: { code: 'call_failed', message: errorMessage(error) } });
        }
      } finally {
        if (mine === generation) {
          stopTicker();
        }
      }
    },
    dismissToast() {
      set({ toast: null });
    },
  }));
}

/** "412 KB", "1.4 MB", "820 B". */
export function fileSize(bytes: number): string {
  if (bytes < 1000) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1_000_000) {
    return `${String(Math.round(bytes / 1000))} KB`;
  }
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** The last `keep` folders of a path (`…\Verdict reports\verdict-report-41`), for tight places. */
export function shortPath(path: string, keep = 2): string {
  const separator = path.includes('\\') ? '\\' : '/';
  const parts = path.split(/[\\/]/).filter((part) => part !== '');
  if (parts.length <= keep) {
    return path;
  }
  return `…${separator}${parts.slice(-keep).join(separator)}`;
}

/** The headline of a failed build. */
export function shareFailureTitle(failure: ShareFailure): string {
  switch (failure.code) {
    case 'not_found':
      return 'This run is not stored';
    case 'invalid_destination':
      return 'That folder cannot be used';
    case 'write_failed':
      return 'The report could not be written';
    case 'call_failed':
      return 'The report could not be built';
  }
}

let appStore: StoreApi<ShareState> | undefined;

export function installShareStore(store: StoreApi<ShareState>): void {
  appStore = store;
}

/** The installed store; without one, a store that asks whichever system backend is installed. */
export function shareStore(): StoreApi<ShareState> {
  appStore ??= createShareStore(systemBackend);
  return appStore;
}

export function useShare<T>(selector: (state: ShareState) => T): T {
  return useStore(shareStore(), selector);
}
