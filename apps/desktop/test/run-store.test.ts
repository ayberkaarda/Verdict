import { describe, expect, it } from 'vitest';
import { elapsedMs, endReason } from '../src/engine/run-state';
import { createRunStore } from '../src/engine/run-store';
import { DEMO_PROJECT_PATH, demoRunEvents, demoSeed, replayDemoRun } from '../src/dev/demo-run';

class MemoryStorage implements Storage {
  private readonly data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

const target = { kind: 'managed', projectPath: DEMO_PROJECT_PATH } as const;

describe('run store', () => {
  it('routes events of the current run and buffers events that arrive before begin', () => {
    const store = createRunStore();
    const [first, second] = demoRunEvents();
    if (first === undefined || second === undefined) {
      throw new Error('fixture is empty');
    }
    // The engine can emit before the start call has returned.
    store.getState().receive({ runId: '7', event: first.event }, 10_000);
    store.getState().begin({ runId: '7', mode: 'quick', target, startedAt: 10_000 });
    store.getState().receive({ runId: '7', event: second.event }, 10_600);
    store.getState().receive({ runId: 'other', event: second.event }, 10_700);

    const current = store.getState().current;
    expect(current?.runId).toBe('7');
    expect(current?.logs.map((row) => row.atMs)).toEqual([0, 600]);
    expect(store.getState().projects[0]?.path).toBe(DEMO_PROJECT_PATH);
  });

  it('records a finished run in History and on its project, and persists both', () => {
    const storage = new MemoryStorage();
    const store = createRunStore({ storage });
    store.getState().begin({ runId: '42', mode: 'quick', target, startedAt: 0 });
    for (const { atMs, event } of demoRunEvents()) {
      store.getState().receive({ runId: '42', event }, atMs);
    }
    const { history, projects, current } = store.getState();
    expect(current?.status).toBe('completed');
    expect(history.map((run) => run.runId)).toEqual(['42']);
    expect(projects[0]?.lastRun).toMatchObject({ runId: '42', mode: 'quick' });
    expect(projects[0]?.lastRun?.score).toBeCloseTo(current?.score?.overall ?? -1);

    const reloaded = createRunStore({ storage });
    expect(reloaded.getState().history.map((run) => run.runId)).toEqual(['42']);
    expect(reloaded.getState().projects[0]?.path).toBe(DEMO_PROJECT_PATH);
  });

  it('stores the redacted display target in History, never the attach URL the run started with', () => {
    const storage = new MemoryStorage();
    const store = createRunStore({ storage });
    const seeded = 'http://user:hunter2@localhost:3000/login?token=SEEDED-TOKEN#frag';
    const shown = { kind: 'attach', url: 'http://localhost:3000/login' } as const;
    store.getState().begin({
      runId: '43',
      mode: 'quick',
      target: { kind: 'attach', url: seeded },
      startedAt: 0,
    });
    for (const { atMs, event } of demoRunEvents()) {
      const reported =
        event.type === 'run_finished'
          ? { ...event, summary: { ...event.summary, runId: '43', target: shown } }
          : event;
      store.getState().receive({ runId: '43', event: reported }, atMs);
    }
    expect(store.getState().history[0]?.target).toEqual(shown);
    const persisted = storage.getItem(storage.key(0) ?? '') ?? '';
    expect(persisted).toContain('http://localhost:3000/login');
    expect(persisted).not.toContain('SEEDED-TOKEN');
    expect(persisted).not.toContain('hunter2');
    expect(createRunStore({ storage }).getState().history[0]?.target).toEqual(shown);
  });

  it('keeps at most five recent projects, most recent first', () => {
    const store = createRunStore();
    for (let index = 0; index < 7; index += 1) {
      store.getState().rememberProject(`D:\\p${String(index)}`);
    }
    store.getState().rememberProject('D:\\p3');
    expect(store.getState().projects.map((project) => project.name)).toEqual([
      'p3',
      'p6',
      'p5',
      'p4',
      'p2',
    ]);
    store.getState().setProjectTrust('D:\\p5', false);
    expect(store.getState().projects[2]?.trusted).toBe(false);
  });

  it('uses the seed only when storage holds nothing', () => {
    const storage = new MemoryStorage();
    const seed = demoSeed(Date.UTC(2026, 11, 4, 12));
    expect(createRunStore({ storage, seed }).getState().history).toHaveLength(seed.history.length);

    const used = new MemoryStorage();
    const store = createRunStore({ storage: used });
    store.getState().rememberProject('D:\\mine');
    expect(
      createRunStore({ storage: used, seed })
        .getState()
        .projects.map((p) => p.name),
    ).toEqual(['mine']);
  });
});

describe('demo run fixture', () => {
  it('is a complete Phase 1 Quick run without model phases', () => {
    const events = demoRunEvents();
    const times = events.map((entry) => entry.atMs);
    expect(times).toEqual([...times].sort((a, b) => a - b));

    const run = replayDemoRun({ runId: '42', startedAt: 0 }, events);
    expect(run.status).toBe('completed');
    expect(run.phases.planning?.status).toBe('skipped');
    expect(run.phases.generating?.status).toBe('skipped');
    expect(run.phases.analyzing?.status).toBe('skipped');
    expect(run.tests).toHaveLength(15);
    expect(run.tests.every((test) => test.state !== 'running')).toBe(true);
    expect(run.score?.functional).toBe(0.5);
    expect(run.score?.notes).toEqual([
      'Functional score is capped at 0.5 because a p0 test failed or timed out.',
    ]);
    expect(run.score?.security).toBeNull();
    // Phase 1 acceptance: a Quick run on a fixture finishes within 90 s.
    expect(elapsedMs(run, 0)).toBeLessThanOrEqual(90_000);
    expect(run.summary?.tests).toMatchObject({ total: 15, failed: 3, passed: 12 });
  });

  it('replays partway for a run in progress', () => {
    const run = replayDemoRun({ runId: '42', startedAt: 0 }, demoRunEvents(), 42_000);
    expect(run.status).toBe('running');
    expect(run.phases.crawling?.status).toBe('active');
    expect(run.tests.some((test) => test.state === 'running')).toBe(true);
  });

  it('ends early with a partial report when the api cannot start', () => {
    const run = replayDemoRun({ runId: '38', startedAt: 0 }, demoRunEvents({ apiFails: true }));
    expect(run.partial).toBe(true);
    expect(run.services.find((service) => service.name === 'api')?.status).toBe('failed');
    expect(run.score).toBeNull();
    expect(endReason(run)).toBe('app failed to start');
  });
});
