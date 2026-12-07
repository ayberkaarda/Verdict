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
 * - `tab`: the section of a finished run (overview | tests | findings | security | log)
 * - `audit`: the dependency audit outcome of the Standard or Deep run played with `at`
 *   (ran | no_consent | registry_changed | attach | failed)
 * - `scan=incomplete`: the scan of that run runs out of its share of the budget
 * - `consent`: open the dependency audit consent dialog on load: `ask` for northwind-shop, or
 *   `changed` for pocket-ledger, whose registry changed since consent
 * - `probe`: how PROBING ends in the Deep run played with `at` (managed | attach_authorised |
 *   not_authorised | declined | deadline); managed asks about a reused admin service in-run
 * - `next=deep`: open the Dashboard as "Authorise on the next run" does (Deep, attach URL)
 * - `setup`: first-run state at start: `browser` (Chromium missing), `nonode` (Node.js missing,
 *   browser ready), `fresh` (both missing), `fail` (Chromium missing; the download fails)
 * - `nonode`: Node.js is missing but the first-run screen was dismissed (Dashboard refusal)
 * - `consents=empty`: an empty trust and consent history
 * - `share`: the answer of Share report (`invalid_destination` | `write_failed`)
 */
import { type RunTab, type ViewName, useNav } from '../app/nav';
import { useAuditConsent } from '../engine/audit-store';
import { createProvidersStore, installProvidersStore } from '../engine/providers-store';
import {
  SETUP_DISMISSED_KEY,
  createProvisioningStore,
  installProvisioningStore,
} from '../engine/provisioning-store';
import { installSystemBackend } from '../engine/system-backend';
import { createShareStore, installShareStore } from '../ui/share';
import type { HistoryBackend } from '../engine/history-backend';
import type { RunBackend } from '../engine/run-backend';
import { createRunStore, installRunStore } from '../engine/run-store';
import { createDemoBackend, playDemoRunFrom } from './demo-backend';
import { createDemoProvidersBackend } from './demo-providers';
import { createDemoHistoryBackend } from './demo-history';
import { createDemoSystemBackend } from './demo-system';
import { DEMO_PROJECT_PATH, demoSeed } from './demo-run';
import { DEMO_PROBE_KINDS, type DemoProbeKind } from './demo-probes';
import { DEMO_AUDIT_KINDS, type DemoAuditKind } from './demo-security';

const VIEWS = new Set<string>(['dashboard', 'run', 'history', 'settings']);
const TABS = new Set<string>(['overview', 'tests', 'findings', 'security', 'log']);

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

  const setup = params.get('setup');
  const share = params.get('share');
  const system = createDemoSystemBackend({
    node: !(setup === 'nonode' || setup === 'fresh' || params.has('nonode')),
    browser: setup === 'browser' || setup === 'fresh' || setup === 'fail' ? 'missing' : 'installed',
    download: setup === 'fail' ? 'fail' : 'complete',
    ...(params.get('consents') === 'empty' ? { history: 'empty' as const } : {}),
    ...(share === 'invalid_destination' || share === 'write_failed' ? { share } : {}),
    shareDelayMs: 2200,
  });
  installSystemBackend(system);
  // The preview remembers nothing between loads: `nonode` alone stands for a dismissed setup.
  const memory = new Map<string, string>(params.has('nonode') ? [[SETUP_DISMISSED_KEY, '1']] : []);
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
    },
  };
  installProvisioningStore(createProvisioningStore(system, { storage }));
  installShareStore(createShareStore(() => system, { storage }));

  const speed = Number(params.get('speed') ?? '1');
  const backend = createDemoBackend({
    speed: Number.isFinite(speed) && speed > 0 ? speed : 1,
    firstRunId: 43,
    planner: () => providers.getState().roles.planner !== null,
    registryChanged: params.get('audit') === 'registry_changed',
    nodeMissing: () => !system.nodeFound(),
  });

  if (at !== null) {
    const mode = params.get('mode');
    const audit = params.get('audit');
    const probe = params.get('probe');
    playDemoRunFrom(store, Number(at) * 1000, {
      planner: !params.has('noroles'),
      mode: mode === 'standard' || mode === 'deep' ? mode : 'quick',
      openapi: params.has('openapi'),
      ...(audit !== null && (DEMO_AUDIT_KINDS as readonly string[]).includes(audit)
        ? { audit: audit as DemoAuditKind }
        : {}),
      incompleteScan: params.get('scan') === 'incomplete',
      ...(probe !== null && (DEMO_PROBE_KINDS as readonly string[]).includes(probe)
        ? { probes: probe as DemoProbeKind }
        : {}),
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
  const tab = params.get('tab');
  if (tab !== null && TABS.has(tab)) {
    useNav.getState().setRunTab(tab as RunTab);
  }
  if (params.get('next') === 'deep') {
    useNav.getState().openDashboardWith({
      mode: 'deep',
      attachUrl: 'http://localhost:5173',
      projectPath: DEMO_PROJECT_PATH,
    });
  }
  const consent = params.get('consent');
  if (consent === 'ask' || consent === 'changed') {
    void useAuditConsent
      .getState()
      .ask(
        backend,
        consent === 'ask' ? DEMO_PROJECT_PATH : 'D:\\work\\pocket-ledger',
        consent === 'ask' ? 'northwind-shop' : 'pocket-ledger',
      );
  }
  const delay = Number(params.get('delay') ?? '120');
  return {
    run: backend,
    history: createDemoHistoryBackend(store, { delayMs: Number.isFinite(delay) ? delay : 120 }),
  };
}
