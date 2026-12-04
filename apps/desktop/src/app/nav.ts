import { create } from 'zustand';

export type ViewName = 'dashboard' | 'run' | 'history' | 'settings' | 'test';

/** A test result opened in TestDetail, and where Back returns to. */
export interface TestTarget {
  runId: string;
  resultId: string;
  /** The screen it was opened from; Back goes there. */
  from: 'run' | 'history';
}

interface NavState {
  view: ViewName;
  /** A finished run opened from History (RunView read-only); `null` shows the current run. */
  historyRunId: string | null;
  /** The project chosen on the Dashboard; `null` falls back to the most recent one. */
  projectPath: string | null;
  /** The result shown in TestDetail. */
  test: TestTarget | null;
  go: (view: ViewName) => void;
  openHistoryRun: (runId: string) => void;
  selectProject: (path: string) => void;
  /** Opens TestDetail; RunView keeps the run it showed, so Back returns to it. */
  openTest: (target: TestTarget) => void;
  /** Leaves TestDetail for the screen it was opened from. */
  closeTest: () => void;
}

export const useNav = create<NavState>()((set) => ({
  view: 'dashboard',
  historyRunId: null,
  projectPath: null,
  test: null,
  go(view) {
    set({ view, historyRunId: null, test: null });
  },
  openHistoryRun(runId) {
    set({ view: 'run', historyRunId: runId, test: null });
  },
  selectProject(path) {
    set({ projectPath: path });
  },
  openTest(target) {
    set({ view: 'test', test: target });
  },
  closeTest() {
    set((state) => ({ view: state.test?.from ?? 'run', test: null }));
  },
}));

/** The rail item a view belongs to: TestDetail lives under the run it came from. */
export function railView(view: ViewName, test: TestTarget | null): ViewName {
  return view === 'test' ? (test?.from ?? 'run') : view;
}
