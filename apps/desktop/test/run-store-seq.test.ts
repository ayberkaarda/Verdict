import { describe, expect, it } from 'vitest';
import type { RunEvent, RunSummary, TestResultSummary } from '../src/engine/run-events';
import { parseRunNotification } from '../src/engine/run-events';
import { createRunStore } from '../src/engine/run-store';

const target = { kind: 'managed', projectPath: 'D:\\work\\shop' } as const;

function result(slug: string, status: TestResultSummary['status']): TestResultSummary {
  return {
    slug,
    status,
    priority: 'p1',
    durationMs: 10,
    failedStepIndex: null,
    errorMessage: status === 'failed' ? 'boom' : null,
  };
}

function finished(runId: string): RunEvent {
  const summary: RunSummary = {
    runId,
    status: 'completed',
    partial: false,
    partialReason: null,
    mode: 'quick',
    target: { kind: 'managed', projectPath: '/work/shop' },
    startedAt: 0,
    finishedAt: 5_000,
    pages: [],
    tests: { total: 2, passed: 1, failed: 1, flaky: 0, skipped: 0, timeout: 0 },
    score: null,
    diagnosis: [],
    error: null,
  };
  return { type: 'run_finished', summary, partial: false };
}

const started = (id: string): RunEvent => ({ type: 'test_started', testId: id, title: id });
const done = (id: string, status: TestResultSummary['status']): RunEvent => ({
  type: 'test_finished',
  testId: id,
  result: result(id, status),
});
const log = (message: string): RunEvent => ({ type: 'log', level: 'info', message });

describe('run store event ordering', () => {
  it('keeps the engine seq on parsed notifications', () => {
    expect(parseRunNotification('engine.event', { runId: 'r', seq: 7, event: log('hi') })).toEqual({
      runId: 'r',
      seq: 7,
      event: log('hi'),
    });
  });

  it('replays events buffered before begin in seq order', () => {
    const store = createRunStore();
    store.getState().receive({ runId: 'r', seq: 3, event: done('t1', 'passed') }, 30);
    store.getState().receive({ runId: 'r', seq: 2, event: started('t1') }, 20);
    store.getState().receive({ runId: 'r', seq: 1, event: log('first') }, 10);
    store.getState().begin({ runId: 'r', mode: 'quick', target, startedAt: 0 });
    const current = store.getState().current;
    expect(current?.tests).toMatchObject([{ id: 't1', state: 'passed' }]);
    expect(current?.logs[0]?.message).toBe('first');
  });

  it('does not let a delayed test_started reopen a finished test', () => {
    const store = createRunStore();
    store.getState().begin({ runId: 'r', mode: 'quick', target, startedAt: 0 });
    store.getState().receive({ runId: 'r', seq: 1, event: log('first') }, 10);
    store.getState().receive({ runId: 'r', seq: 3, event: done('t1', 'failed') }, 30);
    store.getState().receive({ runId: 'r', seq: 2, event: started('t1') }, 40);
    expect(store.getState().current?.tests).toMatchObject([{ id: 't1', state: 'failed' }]);
  });

  it('applies each seq of a run once', () => {
    const store = createRunStore();
    store.getState().begin({ runId: 'r', mode: 'quick', target, startedAt: 0 });
    store.getState().receive({ runId: 'r', seq: 1, event: log('once') }, 10);
    store.getState().receive({ runId: 'r', seq: 1, event: log('once') }, 11);
    expect(store.getState().current?.logs.map((row) => row.message)).toEqual(['once']);
  });

  it('after run_finished, only a late result changes the History record', () => {
    const store = createRunStore();
    store.getState().begin({ runId: 'r', mode: 'quick', target, startedAt: 0 });
    store.getState().receive({ runId: 'r', seq: 1, event: started('t1') }, 10);
    store.getState().receive({ runId: 'r', seq: 2, event: done('t1', 'passed') }, 20);
    store.getState().receive({ runId: 'r', seq: 3, event: started('t2') }, 30);
    // seq 4 (t2's result) and 5 are still on their way when run_finished arrives.
    store.getState().receive({ runId: 'r', seq: 6, event: finished('r') }, 60);
    expect(store.getState().history[0]?.tests).toMatchObject([
      { id: 't1', state: 'passed' },
      { id: 't2', state: 'skipped' },
    ]);
    const logsAtFinish = store.getState().history[0]?.logs.length;

    store.getState().receive({ runId: 'r', seq: 5, event: log('stale') }, 70);
    store.getState().receive({ runId: 'r', seq: 4, event: done('t2', 'failed') }, 80);
    store.getState().receive({ runId: 'r', seq: 7, event: started('t3') }, 90);

    const record = store.getState().history[0];
    expect(record?.tests).toMatchObject([
      { id: 't1', state: 'passed' },
      { id: 't2', state: 'failed', message: 'boom' },
    ]);
    expect(record?.logs.length).toBe(logsAtFinish);
    expect(record?.logs.some((row) => row.message === 'stale')).toBe(false);
    expect(store.getState().current?.tests).toEqual(record?.tests);
    expect(store.getState().history).toHaveLength(1);
  });
});
