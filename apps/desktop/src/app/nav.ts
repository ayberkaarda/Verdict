import { create } from 'zustand';

export type ViewName = 'dashboard' | 'run' | 'history' | 'settings';

interface NavState {
  view: ViewName;
  /** A finished run opened from History (RunView read-only); `null` shows the current run. */
  historyRunId: string | null;
  /** The project chosen on the Dashboard; `null` falls back to the most recent one. */
  projectPath: string | null;
  go: (view: ViewName) => void;
  openHistoryRun: (runId: string) => void;
  selectProject: (path: string) => void;
}

export const useNav = create<NavState>()((set) => ({
  view: 'dashboard',
  historyRunId: null,
  projectPath: null,
  go(view) {
    set({ view, historyRunId: null });
  },
  openHistoryRun(runId) {
    set({ view: 'run', historyRunId: runId });
  },
  selectProject(path) {
    set({ projectPath: path });
  },
}));
