import { useStore } from 'zustand';
import { type StoreApi, createStore } from 'zustand/vanilla';
import type { RunEvent, RunEventEnvelope, RunMode, RunTarget } from './run-events';
import {
  type RunState,
  applyLateResult,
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

/**
 * How a probe authorisation question of a run ended in this renderer: answered (the engine
 * accepted), declined before the start, or no longer pending (the engine refused the answer
 * because it no longer waited), or closed after it was withdrawn. The engine's own outcome is the
 * probe summary.
 */
export type ProbeDecision = 'authorised' | 'declined' | 'no_longer_pending' | 'withdrawn';

export interface RunStoreState {
  /** The run on screen in RunView: running, or the last one that finished. */
  current: RunState | null;
  /** Finished runs, newest first. */
  history: RunState[];
  projects: RecentProject[];
  /** Starts following a run the engine accepted. Replays events that arrived first. */
  begin: (init: RunInit) => void;
  /** Routes an engine event to its run. `receivedAt` is wall-clock ms. */
  receive: (envelope: RunEventEnvelope, receivedAt: number) => void;
  /** Probe decisions by run id and origin; kept with the store, not with a mounted view. */
  probeDecisions: Readonly<Record<string, Readonly<Record<string, ProbeDecision>>>>;
  recordProbeDecision: (runId: string, origin: string, decision: ProbeDecision) => void;
  rememberProject: (path: string) => void;
  setProjectTrust: (path: string, trusted: boolean) => void;
}

/** What the renderer knows about a run it starts following. */
export interface RunInit {
  runId: string;
  mode: RunMode;
  target: RunTarget;
  startedAt: number;
  /** Origins the user authorised for probes before the run started (this run only). */
  probeOrigins?: readonly string[] | undefined;
}

type Persisted = Pick<RunStoreState, 'history' | 'projects'>;

interface ReceivedEvent {
  seq: number;
  event: RunEvent;
  receivedAt: number;
}

/**
 * What the renderer knows about the event stream of the run on screen. The engine numbers each
 * run's events from 1 (`seq`); the bridge may still deliver them late, twice or out of order.
 */
interface RunStream {
  init: RunInit;
  /** Applied events in `seq` order, so a late one can be slotted in and the run re-derived. */
  events: ReceivedEvent[];
  seen: Set<number>;
  /** `seq` of `run_finished`, once it arrived. */
  finishedSeq: number | undefined;
}

/** Inserts keeping `seq` order; returns whether the event went to the end. */
function insertBySeq(events: ReceivedEvent[], entry: ReceivedEvent): boolean {
  let index = events.length;
  while (index > 0 && (events[index - 1]?.seq ?? 0) > entry.seq) {
    index -= 1;
  }
  events.splice(index, 0, entry);
  return index === events.length - 1;
}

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
  let stream: RunStream | undefined;
  const stored = load(storage);
  const initial =
    stored.history.length === 0 && stored.projects.length === 0 && options.seed !== undefined
      ? options.seed
      : stored;

  const store = createStore<RunStoreState>()((set, get) => ({
    current: null,
    history: initial.history,
    projects: initial.projects,
    probeDecisions: {},

    recordProbeDecision(runId, origin, decision) {
      const key = origin.replace(/\/+$/, '');
      set((state) => {
        const prev = state.probeDecisions[runId] ?? {};
        // A recorded answer stands: a later refusal of a repeated answer does not undo it.
        if (decision === 'no_longer_pending' && prev[key] !== undefined) {
          return state;
        }
        return {
          probeDecisions: { ...state.probeDecisions, [runId]: { ...prev, [key]: decision } },
        };
      });
    },

    begin(init) {
      stream = { init, events: [], seen: new Set(), finishedSeq: undefined };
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
      // Events that arrived before the start call returned, replayed in the engine's order.
      const early = pending.get(init.runId) ?? [];
      pending.delete(init.runId);
      const ordered = early
        .map((entry, index) => ({ ...entry, order: entry.envelope.seq ?? index }))
        .sort((a, b) => a.order - b.order);
      for (const { envelope, receivedAt } of ordered) {
        get().receive(envelope, receivedAt);
      }
    },

    receive(envelope, receivedAt) {
      const { current } = get();
      if (current?.runId !== envelope.runId || stream?.init.runId !== envelope.runId) {
        // The start call has not returned yet: keep the event for `begin`.
        const queue = pending.get(envelope.runId) ?? [];
        if (queue.length < MAX_PENDING_EVENTS) {
          queue.push({ envelope, receivedAt });
          pending.set(envelope.runId, queue);
        }
        return;
      }
      const run = stream;
      const lastSeq = run.events.at(-1)?.seq ?? 0;
      // The demo stream has no seq; it is in order by construction.
      const seq = envelope.seq ?? lastSeq + 1;
      if (run.seen.has(seq)) {
        return;
      }
      const { event } = envelope;

      if (run.finishedSeq !== undefined) {
        // The record is frozen. Only a test result the engine sent before `run_finished` may
        // still land; it corrects the test it belongs to, in the run and in History.
        if (event.type !== 'test_finished' || seq > run.finishedSeq) {
          return;
        }
        run.seen.add(seq);
        insertBySeq(run.events, { seq, event, receivedAt });
        const corrected = applyLateResult(current, event);
        set((state) => ({
          current: corrected,
          history: state.history.map((record) =>
            record.runId === corrected.runId ? applyLateResult(record, event) : record,
          ),
        }));
        return;
      }

      run.seen.add(seq);
      const appended = insertBySeq(run.events, { seq, event, receivedAt });
      const next = appended
        ? applyRunEvent(current, event, receivedAt - current.startedAt)
        : // A late event: derive the run again from the events in engine order.
          run.events.reduce(
            (state, entry) =>
              applyRunEvent(state, entry.event, entry.receivedAt - run.init.startedAt),
            createRunState(run.init),
          );
      if (event.type === 'run_finished') {
        run.finishedSeq = seq;
      }
      if (next === current) {
        return;
      }
      if (next.status === 'running' || current.status !== 'running') {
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
