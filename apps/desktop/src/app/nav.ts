import { create } from 'zustand';
import type { RunMode } from '../engine/run-events';

export type ViewName = 'dashboard' | 'run' | 'history' | 'settings' | 'test';

/** The sections of a finished run in RunView. */
export type RunTab = 'overview' | 'tests' | 'findings' | 'security' | 'log';

/**
 * A test result opened in TestDetail, and where Back returns to. A finding owned by a page (a
 * visual change) has no result: it opens by `findingId` with `resultId` null.
 */
export interface TestTarget {
  runId: string;
  resultId: string | null;
  /** A page-owned finding to show instead of a result's failure bundle. */
  findingId?: string;
  /** The screen it was opened from; Back goes there. */
  from: 'run' | 'history';
}

/** The ViewTransition key of a TestDetail target. */
export function testKeyOf(test: TestTarget | null): string {
  return test === null ? '' : (test.resultId ?? `finding:${test.findingId ?? ''}`);
}

/**
 * What the Dashboard opens with after "Authorise on the next run": Deep, the origin that was
 * clicked as the attach URL, and the project the run belonged to (null when this window does not
 * know its folder: the attach run is then tied to no project, never to another one).
 */
export interface DashboardPrefill {
  mode: RunMode;
  attachUrl: string;
  projectPath: string | null;
}

interface NavState {
  view: ViewName;
  /** A finished run opened from History (RunView read-only); `null` shows the current run. */
  historyRunId: string | null;
  /** The project chosen on the Dashboard; `null` falls back to the most recent one. */
  projectPath: string | null;
  /** The result shown in TestDetail. */
  test: TestTarget | null;
  /** The section a finished run shows; kept while TestDetail is open, so Back returns to it. */
  runTab: RunTab;
  setRunTab: (tab: RunTab) => void;
  go: (view: ViewName) => void;
  openHistoryRun: (runId: string) => void;
  selectProject: (path: string) => void;
  /** Opens TestDetail; RunView keeps the run it showed, so Back returns to it. */
  openTest: (target: TestTarget) => void;
  /** Leaves TestDetail for the screen it was opened from. */
  closeTest: () => void;
  /** Set by `openDashboardWith`, consumed (and cleared) by the Dashboard. */
  dashboardPrefill: DashboardPrefill | null;
  openDashboardWith: (prefill: DashboardPrefill) => void;
  takeDashboardPrefill: () => DashboardPrefill | null;
}

export const useNav = create<NavState>()((set, get) => ({
  view: 'dashboard',
  historyRunId: null,
  projectPath: null,
  test: null,
  runTab: 'overview',
  setRunTab(tab) {
    set({ runTab: tab });
  },
  go(view) {
    set({ view, historyRunId: null, test: null });
  },
  openHistoryRun(runId) {
    set((state) => ({
      view: 'run',
      historyRunId: runId,
      test: null,
      runTab: state.historyRunId === runId ? state.runTab : 'overview',
    }));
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
  dashboardPrefill: null,
  openDashboardWith(prefill) {
    set({ view: 'dashboard', historyRunId: null, test: null, dashboardPrefill: prefill });
  },
  takeDashboardPrefill() {
    const prefill = get().dashboardPrefill;
    if (prefill !== null) {
      set({ dashboardPrefill: null });
    }
    return prefill;
  },
}));

/** The rail item a view belongs to: TestDetail lives under the run it came from. */
export function railView(view: ViewName, test: TestTarget | null): ViewName {
  return view === 'test' ? (test?.from ?? 'run') : view;
}
