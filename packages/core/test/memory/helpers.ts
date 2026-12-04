import type { ElementFingerprint, Locator, Step, TestSpec } from '@verdict/shared';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { SpecStore, type ResultInput, type SpecStoreOptions } from '../../src/memory/index.js';
import { RunStore } from '../../src/orchestrator/run-store.js';

export const T0 = 1_800_000_000_000;

export interface Harness {
  readonly db: DatabaseService;
  readonly runStore: RunStore;
  readonly store: SpecStore;
  readonly projectId: string;
  /** Creates a run of the project whose start time is later than every earlier run. */
  newRun(id?: string): string;
  /** Records a spec in `runId` the way the orchestrator does and returns its revision id. */
  addSpec(spec: TestSpec, runId: string): string;
  specIdOf(slug: string): string;
  setNow(value: number): void;
  close(): void;
}

export function harness(options: Omit<SpecStoreOptions, 'now'> = {}): Harness {
  const db = createDatabase({ filePath: ':memory:' });
  const runStore = new RunStore(db);
  let clock = T0;
  const store = new SpecStore(db, { ...options, now: () => clock });
  const projectId = runStore.ensureProject('/work/app', 'app', T0).id;
  let runs = 0;
  return {
    db,
    runStore,
    store,
    projectId,
    newRun(id) {
      runs += 1;
      clock += 1000;
      const runId = id ?? `run-${String(runs)}`;
      runStore.createRun({
        id: runId,
        projectId,
        target: { kind: 'managed', projectPath: '/work/app' },
        mode: 'quick',
        startedAt: T0 + runs * 60_000,
      });
      return runId;
    },
    addSpec(spec, runId) {
      return runStore.recordSpec(projectId, spec, runId, clock);
    },
    specIdOf(slug) {
      const row = db.sqlite
        .prepare('select id from test_specs where project_id = ? and slug = ?')
        .get(projectId, slug) as { id: string } | undefined;
      if (row === undefined) throw new Error(`no spec ${slug}`);
      return row.id;
    },
    setNow(value) {
      clock = value;
    },
    close() {
      db.close();
    },
  };
}

export const loginButton: Locator = { by: 'role', role: 'button', name: 'Sign in' };

export function makeSpec(
  slug: string,
  overrides: Partial<Omit<TestSpec, 'slug'>> & { steps?: Step[] } = {},
): TestSpec {
  return {
    slug,
    title: `Spec ${slug}`,
    category: 'form',
    priority: 'p1',
    requiresAuth: false,
    origin: 'llm',
    steps: [
      { action: 'goto', path: '/login' },
      { action: 'fill', target: { by: 'label', text: 'Email' }, value: 'a@example.test' },
      { action: 'click', target: loginButton },
      { action: 'expect_url', pattern: '/dashboard' },
    ],
    ...overrides,
  };
}

export function result(
  status: ResultInput['status'],
  extra: Partial<ResultInput> = {},
): ResultInput {
  return {
    status,
    durationMs: 120.4,
    failedStepIndex: status === 'failed' ? 2 : null,
    errorMessage: status === 'failed' ? 'locator matched nothing' : null,
    actionHistory: [{ t: 1, action: 'goto', ok: true, durationMs: 10 }],
    ...extra,
  };
}

export function fingerprint(overrides: Partial<ElementFingerprint> = {}): ElementFingerprint {
  return {
    role: 'button',
    name: 'Sign in',
    testId: 'login-submit',
    label: null,
    placeholder: null,
    inputType: null,
    inputName: null,
    nearbyText: 'Welcome back',
    tag: 'button',
    ...overrides,
  };
}
