import { useStore } from 'zustand';
import { type StoreApi, createStore } from 'zustand/vanilla';
import { errorMessage } from '../app/backend';
import { type ReportShareFile, type SystemBackend, systemBackend } from '../engine/system-backend';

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
  /**
   * The folder the shell remembers for reports (a new subfolder is created inside it), for
   * display only: the shell chooses the destination, never the renderer.
   */
  destination: string | null;
  /** Index of the step shown as running while building. */
  step: number;
  result: { directory: string; files: ReportShareFile[] } | null;
  failure: ShareFailure | null;
  /** The last saved report, announced after the dialog closes. */
  toast: { directory: string; runLabel: string } | null;
  /** The shell's folder picker may be open: the share waits for the user's choice. */
  picking: boolean;
  openFor: (request: ShareRequest) => void;
  close: () => void;
  /** Builds into a folder the user picks now ("Change…", "Choose another folder…"). */
  chooseFolder: () => Promise<void>;
  /** Builds into the remembered folder, or asks for one when none is remembered. */
  build: () => Promise<void>;
  dismissToast: () => void;
}

interface Options {
  /** Cadence of the step list while the engine works. */
  stepMs?: number;
}

/**
 * The Share report flow (SPEC §9.8): explain → building → done, or failed. The shell chooses the
 * folder (the remembered one, or one picked in its native dialog) and asks the engine to write
 * the bundle in one call; the renderer never names a destination. While the shell may be showing
 * its picker the dialog stays on "explain" with a busy button; with a remembered folder the step
 * list advances on a cadence and waits on the last step until the engine replies. Building
 * cannot be cancelled: the engine leaves nothing partial on failure.
 */
export function createShareStore(
  backend: () => SystemBackend,
  options: Options = {},
): StoreApi<ShareState> {
  const stepMs = options.stepMs ?? 650;
  let ticker: ReturnType<typeof setInterval> | undefined;
  const stopTicker = () => {
    if (ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };
  /** Bumped by every share and every open: a reply for an older one is ignored. */
  let generation = 0;
  let opens = 0;

  return createStore<ShareState>()((set, get) => {
    const startSteps = () => {
      set({ view: 'building', step: 0, failure: null, result: null, picking: false });
      stopTicker();
      ticker = setInterval(() => {
        set((state) =>
          state.view === 'building' && state.step < SHARE_STEPS.length - 1
            ? { step: state.step + 1 }
            : state,
        );
      }, stepMs);
    };

    const share = async (chooseFolder: boolean) => {
      const { request, view, picking } = get();
      if (request === null || view === 'building' || picking) {
        return;
      }
      const mine = ++generation;
      // The shell opens its picker when asked to, or when it remembers no folder.
      const asks = chooseFolder || get().destination === null;
      if (asks) {
        set({ picking: true });
      } else {
        startSteps();
      }
      try {
        const result = await backend().shareRun(request.runId, { chooseFolder });
        if (mine !== generation) {
          return;
        }
        if (result.ok) {
          set({
            view: 'done',
            step: SHARE_STEPS.length,
            destination: result.folder,
            result: { directory: result.directory, files: result.files },
          });
        } else if (result.code === 'cancelled') {
          set({ view: view === 'failed' ? 'failed' : 'explain' });
        } else {
          set({
            view: 'failed',
            // An unusable folder is forgotten by the shell; another failure keeps it.
            destination: result.code === 'invalid_destination' ? null : result.folder,
            failure: { code: result.code, message: result.message },
          });
        }
      } catch (error) {
        if (mine === generation) {
          set({ view: 'failed', failure: { code: 'call_failed', message: errorMessage(error) } });
        }
      } finally {
        if (mine === generation) {
          stopTicker();
          set({ picking: false });
        }
      }
    };

    return {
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
        const mine = ++opens;
        stopTicker();
        set({
          open: true,
          request,
          view: 'explain',
          step: 0,
          result: null,
          failure: null,
          toast: null,
          picking: false,
        });
        backend()
          .shareFolder()
          .then(
            (folder) => {
              if (mine === opens) {
                set({ destination: folder });
              }
            },
            () => {
              // Unknown: the shell asks for a folder when building.
            },
          );
      },
      close() {
        const { view, result, request, picking } = get();
        if (view === 'building' || picking) {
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
      chooseFolder() {
        return share(true);
      },
      build() {
        return share(false);
      },
      dismissToast() {
        set({ toast: null });
      },
    };
  });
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
