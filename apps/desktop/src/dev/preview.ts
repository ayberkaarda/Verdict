/**
 * Headless preview bootstrap (dev server outside the desktop shell). URL parameters:
 * - `view`: dashboard | run | history | settings
 * - `at`: put the demo run on screen as if it started this many seconds ago
 * - `run`: open this finished run from History read-only
 * - `project`: preselect a recent project by folder name
 * - `speed`: playback speed of runs started from the Dashboard
 * - `empty`: start without seeded History and projects
 */
import { type ViewName, useNav } from '../app/nav';
import type { RunBackend } from '../engine/run-backend';
import { createRunStore, installRunStore } from '../engine/run-store';
import { createDemoBackend, playDemoRunFrom } from './demo-backend';
import { demoSeed } from './demo-run';

const VIEWS = new Set<string>(['dashboard', 'run', 'history', 'settings']);

export function startPreview(params: URLSearchParams): RunBackend {
  const seed = params.has('empty') ? undefined : demoSeed(Date.now());
  const store = createRunStore(seed === undefined ? {} : { seed });
  installRunStore(store);

  const speed = Number(params.get('speed') ?? '1');
  const at = params.get('at');
  const backend = createDemoBackend({
    speed: Number.isFinite(speed) && speed > 0 ? speed : 1,
    firstRunId: at === null ? 42 : 43,
  });

  if (at !== null) {
    playDemoRunFrom(store, Number(at) * 1000);
  }

  const project = params.get('project');
  if (project !== null) {
    const match = store.getState().projects.find((entry) => entry.name === project);
    if (match !== undefined) {
      useNav.getState().selectProject(match.path);
    }
  }

  const view = params.get('view');
  const run = params.get('run');
  if (run !== null) {
    useNav.getState().openHistoryRun(run);
  } else if (view !== null && VIEWS.has(view)) {
    useNav.getState().go(view as ViewName);
  }
  return backend;
}
