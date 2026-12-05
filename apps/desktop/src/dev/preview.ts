/**
 * Headless preview bootstrap (dev server outside the desktop shell). URL parameters:
 * - `view`: dashboard | run | history | settings | test (with `result`)
 * - `result`: open TestDetail for this result id (for example `r42-gen-3`)
 * - `at`: put the demo run on screen as if it started this many seconds ago
 * - `run`: open this finished run from History read-only
 * - `project`: preselect a recent project by folder name
 * - `speed`: playback speed of runs started from the Dashboard
 * - `empty`: start without seeded History and projects
 * - `noroles`: start with no model for either role
 * - `finding`: open a page-owned finding (a visual change) of `run` in TestDetail
 * - `mode`: quick | standard | deep for the demo run played with `at` (adaptive rounds)
 * - `openapi`: the run played with `at` is an attach run whose reused api asks for an OpenAPI
 *   operation approval
 * - `ask`: start without the OpenAI consent and let the Analyzer pick this profile id, which
 *   opens the cloud consent dialog
 */
import { type ViewName, useNav } from '../app/nav';
import { createProvidersStore, installProvidersStore } from '../engine/providers-store';
import type { HistoryBackend } from '../engine/history-backend';
import type { RunBackend } from '../engine/run-backend';
import { createRunStore, installRunStore } from '../engine/run-store';
import { createDemoBackend, playDemoRunFrom } from './demo-backend';
import { createDemoProvidersBackend } from './demo-providers';
import { createDemoHistoryBackend } from './demo-history';
import { demoSeed } from './demo-run';

const VIEWS = new Set<string>(['dashboard', 'run', 'history', 'settings']);

export function startPreview(params: URLSearchParams): {
  run: RunBackend;
  history: HistoryBackend;
} {
  const at = params.get('at');
  // With `at`, run #42 plays live instead of being in History already.
  const seed = params.has('empty') ? undefined : demoSeed(Date.now(), { latest: at === null });
  const store = createRunStore(seed === undefined ? {} : { seed });
  installRunStore(store);

  const ask = params.get('ask');
  const providers = createProvidersStore(
    createDemoProvidersBackend({
      delayMs: 220,
      noRoles: params.has('noroles'),
      ...(ask === null ? {} : { consented: [], noAnalyzer: true }),
    }).backend,
  );
  installProvidersStore(providers);
  void providers
    .getState()
    .load()
    .then(async () => {
      if (ask !== null) {
        await providers.getState().assignRole('analyzer', ask);
      }
    });

  const speed = Number(params.get('speed') ?? '1');
  const backend = createDemoBackend({
    speed: Number.isFinite(speed) && speed > 0 ? speed : 1,
    firstRunId: 43,
    planner: () => providers.getState().roles.planner !== null,
  });

  if (at !== null) {
    const mode = params.get('mode');
    playDemoRunFrom(store, Number(at) * 1000, {
      planner: !params.has('noroles'),
      mode: mode === 'standard' || mode === 'deep' ? mode : 'quick',
      openapi: params.has('openapi'),
    });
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
  const result = params.get('result');
  if (result !== null) {
    const runId = /^r(\d+)-/.exec(result)?.[1] ?? '42';
    // Back from TestDetail returns to the result's run: live with `at`, else from History.
    const owner = run ?? (at === null || runId !== '42' ? runId : null);
    if (owner !== null && view !== 'history') {
      useNav.getState().openHistoryRun(owner);
    }
    useNav
      .getState()
      .openTest({ runId, resultId: result, from: view === 'history' ? 'history' : 'run' });
  } else if (run !== null && params.get('finding') !== null) {
    useNav.getState().openHistoryRun(run);
    useNav.getState().openTest({
      runId: run,
      resultId: null,
      findingId: params.get('finding') ?? '',
      from: 'run',
    });
  } else if (run !== null) {
    useNav.getState().openHistoryRun(run);
  } else if (view !== null && VIEWS.has(view)) {
    useNav.getState().go(view as ViewName);
  }
  const delay = Number(params.get('delay') ?? '120');
  return {
    run: backend,
    history: createDemoHistoryBackend(store, { delayMs: Number.isFinite(delay) ? delay : 120 }),
  };
}
