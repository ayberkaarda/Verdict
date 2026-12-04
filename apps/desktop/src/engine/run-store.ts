import { useStore } from 'zustand';
import { type StoreApi, createStore } from 'zustand/vanilla';
import type { RunEventEnvelope, RunMode, RunTarget } from './run-events';
import {
  type RunState,
  applyRunEvent,
  createRunState,
  folderName,
  projectNameOf,
} from './run-state';

/** Recent projects on the Dashboard (SPEC §10: the last five). */
export const MAX_RECENT_PROJECTS = 5;
/** Finished runs kept for History in this renderer. */
export const MAX_HISTORY_RUNS = 50;
/** Log rows kept with a finished run. */
export const HISTORY_LOG_ROWS = 400;
/** Events for a run id the renderer has not started following yet. */
const MAX_PENDING_EVENTS = 500;

const STORAGE_KEY = 'verdict.runs.v1';

export interface RecentProject {
  path: string;
  name: string;
  /** `null`: not asked yet. */
  trusted: boolean | null;
  lastRun?: { runId: string; at: number; score: number | null; mode: RunMode };
}

export interface RunStoreState {
  /** The run on screen in RunView: running, or the last one that finished. */
  current: RunState | null;
  /** Finished runs, newest first. */
  history: RunState[];
  projects: RecentProject[];
  /** Starts following a run the engine accepted. Replays events that arrived first. */
  begin: (init: { runId: string; mode: RunMode; target: RunTarget; startedAt: number }) => void;
  /** Routes an engine event to its run. `receivedAt` is wall-clock ms. */
  receive: (envelope: RunEventEnvelope, receivedAt: number) => void;
  rememberProject: (path: string) => void;
  setProjectTrust: (path: string, trusted: boolean) => void;
}

type Persisted = Pick<RunStoreState, 'history' | 'projects'>;

function load(storage: Storage | undefined): Persisted {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (raw === null || raw === undefined) {
      return { history: [], projects: [] };
    }
    const parsed = JSON.parse(raw) as Partial<Persisted>;
    return {
      history: Array.isArray(parsed.history) ? parsed.history : [],
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
    };
  } catch {
    return { history: [], projects: [] };
  }
}

function save(storage: Storage | undefined, state: Persisted): void {
  try {
    storage?.setItem(
      STORAGE_KEY,
      JSON.stringify({ history: state.history, projects: state.projects }),
    );
  } catch {
    // Storage full or unavailable: History is best effort in the renderer.
  }
}

function projectPathOf(run: RunState): string | undefined {
  return run.target.projectPath;
}

function withProject(
  projects: readonly RecentProject[],
  path: string,
  patch: (prev: RecentProject | undefined) => RecentProject,
): RecentProject[] {
  const prev = projects.find((project) => project.path === path);
  return [patch(prev), ...projects.filter((project) => project.path !== path)].slice(
    0,
    MAX_RECENT_PROJECTS,
  );
}

export interface RunStoreOptions {
  /** Where History and recent projects persist; none in tests. */
  storage?: Storage;
  /** Seed data (the demo preview). Ignored when storage already holds data. */
  seed?: Persisted;
}

export function createRunStore(options: RunStoreOptions = {}): StoreApi<RunStoreState> {
  const { storage } = options;
  const pending = new Map<string, { envelope: RunEventEnvelope; receivedAt: number }[]>();
  const stored = load(storage);
  const initial =
    stored.history.length === 0 && stored.projects.length === 0 && options.seed !== undefined
      ? options.seed
      : stored;

  const store = createStore<RunStoreState>()((set, get) => ({
    current: null,
    history: initial.history,
    projects: initial.projects,

    begin(init) {
      const run = createRunState(init);
      set((state) => {
        const path = projectPathOf(run);
        return {
          current: run,
          projects:
            path === undefined
              ? state.projects
              : withProject(state.projects, path, (prev) => ({
                  path,
                  name: prev?.name ?? projectNameOf(run.target),
                  trusted: prev?.trusted ?? null,
                  ...(prev?.lastRun === undefined ? {} : { lastRun: prev.lastRun }),
                })),
        };
      });
      const early = pending.get(init.runId) ?? [];
      pending.delete(init.runId);
      for (const { envelope, receivedAt } of early) {
        get().receive(envelope, receivedAt);
      }
    },

    receive(envelope, receivedAt) {
      const { current } = get();
      if (current?.runId !== envelope.runId) {
        // The start call has not returned yet: keep the event for `begin`.
        const queue = pending.get(envelope.runId) ?? [];
        if (queue.length < MAX_PENDING_EVENTS) {
          queue.push({ envelope, receivedAt });
          pending.set(envelope.runId, queue);
        }
        return;
      }
      const next = applyRunEvent(current, envelope.event, receivedAt - current.startedAt);
      if (next === current) {
        return;
      }
      if (envelope.event.type !== 'run_finished') {
        set({ current: next });
        return;
      }
      const record: RunState = { ...next, logs: next.logs.slice(-HISTORY_LOG_ROWS) };
      set((state) => {
        const path = projectPathOf(record);
        return {
          current: next,
          history: [record, ...state.history.filter((run) => run.runId !== record.runId)].slice(
            0,
            MAX_HISTORY_RUNS,
          ),
          projects:
            path === undefined
              ? state.projects
              : withProject(state.projects, path, (prev) => ({
                  path,
                  name: prev?.name ?? folderName(path),
                  trusted: prev?.trusted ?? null,
                  lastRun: {
                    runId: record.runId,
                    at: record.startedAt,
                    score: record.score?.overall ?? null,
                    mode: record.mode,
                  },
                })),
        };
      });
    },

    rememberProject(path) {
      set((state) => ({
        projects: withProject(state.projects, path, (prev) => ({
          path,
          name: prev?.name ?? folderName(path),
          trusted: prev?.trusted ?? null,
          ...(prev?.lastRun === undefined ? {} : { lastRun: prev.lastRun }),
        })),
      }));
    },

    setProjectTrust(path, trusted) {
      set((state) => ({
        projects: state.projects.map((project) =>
          project.path === path ? { ...project, trusted } : project,
        ),
      }));
    },
  }));

  if (storage !== undefined) {
    store.subscribe((state, prev) => {
      if (state.history !== prev.history || state.projects !== prev.projects) {
        save(storage, state);
      }
    });
  }
  return store;
}

let appStore: StoreApi<RunStoreState> | undefined;

/** Installs the app's store (once, at startup). */
export function installRunStore(store: StoreApi<RunStoreState>): void {
  appStore = store;
}

export function runStore(): StoreApi<RunStoreState> {
  appStore ??= createRunStore();
  return appStore;
}

export function useRunStore<T>(selector: (state: RunStoreState) => T): T {
  return useStore(runStore(), selector);
}
