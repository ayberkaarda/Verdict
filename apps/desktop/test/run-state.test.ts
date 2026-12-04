import { describe, expect, it } from 'vitest';
import type { RunEvent, TestResultSummary } from '../src/engine/run-events';
import { parseRunNotification } from '../src/engine/run-events';
import {
  MAX_LOG_ROWS,
  type RunState,
  applyRunEvent,
  countTests,
  createRunState,
  describeEvent,
  elapsedMs,
  endReason,
  folderName,
  projectNameOf,
} from '../src/engine/run-state';

function fresh(): RunState {
  return createRunState({
    runId: 'r1',
    mode: 'quick',
    target: { kind: 'managed', projectPath: 'D:\\work\\shop' },
    startedAt: 1_000,
  });
}

function result(
  status: TestResultSummary['status'],
  priority: TestResultSummary['priority'],
  durationMs: number,
  errorMessage: string | null = null,
): TestResultSummary {
  return { slug: 'smoke', status, priority, durationMs, failedStepIndex: null, errorMessage };
}

function apply(state: RunState, events: [number, RunEvent][]): RunState {
  return events.reduce((acc, [atMs, event]) => applyRunEvent(acc, event, atMs), state);
}

describe('applyRunEvent', () => {
  it('tracks phases from started to done and keeps skipped phases', () => {
    const state = apply(fresh(), [
      [0, { type: 'phase', phase: 'discovering', status: 'started', elapsedMs: 0 }],
      [100, { type: 'phase', phase: 'planning', status: 'skipped', elapsedMs: 100 }],
      [4200, { type: 'phase', phase: 'discovering', status: 'done', elapsedMs: 4200 }],
      [4200, { type: 'phase', phase: 'starting_app', status: 'started', elapsedMs: 4200 }],
    ]);
    expect(state.phases.discovering).toEqual({ status: 'done', startedMs: 0, endedMs: 4200 });
    expect(state.phases.planning).toEqual({ status: 'skipped' });
    expect(state.phases.starting_app).toEqual({ status: 'active', startedMs: 4200 });
  });

  it('updates a service in place and keeps its URL when a later event omits it', () => {
    const state = apply(fresh(), [
      [
        0,
        {
          type: 'service_status',
          service: 'web',
          status: 'starting',
          url: 'http://localhost:5173',
        },
      ],
      [10, { type: 'service_status', service: 'api', status: 'starting' }],
      [20, { type: 'service_status', service: 'web', status: 'up' }],
    ]);
    expect(state.services).toEqual([
      { name: 'web', status: 'up', url: 'http://localhost:5173' },
      { name: 'api', status: 'starting' },
    ]);
  });

  it('turns a started test into its result and counts by bucket', () => {
    const state = apply(fresh(), [
      [0, { type: 'test_started', testId: 't1', title: 'Smoke › /' }],
      [0, { type: 'test_started', testId: 't2', title: 'Smoke › /cart' }],
      [0, { type: 'test_started', testId: 't3', title: 'Smoke › /slow' }],
      [
        900,
        {
          type: 'test_finished',
          testId: 't1',
          result: result('passed', 'p0', 900),
        },
      ],
      [
        1200,
        {
          type: 'test_finished',
          testId: 't3',
          result: result('timeout', 'p1', 30_000, 'no response within 30 s'),
        },
      ],
    ]);
    expect(state.tests.map((row) => [row.id, row.state, row.title])).toEqual([
      ['t1', 'passed', 'Smoke › /'],
      ['t2', 'running', 'Smoke › /cart'],
      ['t3', 'timeout', 'Smoke › /slow'],
    ]);
    expect(countTests(state.tests)).toEqual({
      all: 3,
      passed: 1,
      failed: 1,
      flaky: 0,
      running: 1,
      skipped: 0,
    });
  });

  it('ignores a repeated finding and keeps the latest score', () => {
    const finding = {
      id: 'f1',
      severity: 'high',
      title: 'GET /api returns 500',
      target: '/orders',
    } as const;
    const score = {
      overall: 0.7,
      functional: 0.5,
      stability: 0.9,
      a11y: null,
      security: null,
      notes: ['Capped at 50: a p0 test failed'],
    };
    const state = apply(fresh(), [
      [1, { type: 'finding', finding }],
      [2, { type: 'finding', finding }],
      [3, { type: 'score_updated', score }],
    ]);
    expect(state.findings).toHaveLength(1);
    expect(state.score).toEqual(score);
  });

  it('ends the run: open phases close, unfinished tests become skipped, later events are ignored', () => {
    const finished = apply(fresh(), [
      [0, { type: 'phase', phase: 'running', status: 'started', elapsedMs: 0 }],
      [0, { type: 'test_started', testId: 't1', title: 'Smoke › /' }],
      [
        5000,
        {
          type: 'run_finished',
          partial: true,
          summary: {
            runId: 'r1',
            status: 'cancelled',
            partial: true,
            partialReason: 'cancelled',
            mode: 'quick',
            target: { kind: 'managed', projectPath: '/work/shop' },
            startedAt: 1_000,
            finishedAt: 6_000,
            pages: [],
            tests: { total: 1, passed: 0, failed: 0, flaky: 0, skipped: 1, timeout: 0 },
            score: null,
            diagnosis: [],
            error: null,
          },
        },
      ],
    ]);
    expect(finished.status).toBe('cancelled');
    expect(finished.partial).toBe(true);
    expect(finished.phases.running).toEqual({ status: 'done', startedMs: 0, endedMs: 5000 });
    expect(finished.tests[0]?.state).toBe('skipped');
    expect(elapsedMs(finished, 999_999)).toBe(5000);
    expect(endReason(finished)).toBe('cancelled');

    const late = applyRunEvent(finished, { type: 'log', level: 'info', message: 'late' }, 6000);
    expect(late).toBe(finished);
  });

  it('stamps log rows with the run-relative time and caps the window', () => {
    let state = fresh();
    for (let index = 0; index < MAX_LOG_ROWS + 5; index += 1) {
      state = applyRunEvent(state, { type: 'log', level: 'info', message: String(index) }, index);
    }
    expect(state.logs).toHaveLength(MAX_LOG_ROWS);
    expect(state.logs.at(-1)).toMatchObject({
      atMs: MAX_LOG_ROWS + 4,
      message: String(MAX_LOG_ROWS + 4),
    });
    expect(state.logs[0]?.message).toBe('5');
  });

  it('keeps the score out of the log and leaves the input state untouched', () => {
    const before = fresh();
    const after = applyRunEvent(
      before,
      {
        type: 'score_updated',
        score: {
          overall: null,
          functional: null,
          stability: null,
          a11y: null,
          security: null,
          notes: [],
        },
      },
      1,
    );
    expect(after.logs).toHaveLength(0);
    expect(before.score).toBeNull();
  });
});

describe('describeEvent', () => {
  it('tags failures as errors, flaky results and page errors as warnings', () => {
    expect(
      describeEvent(
        { type: 'test_finished', testId: 't', result: result('failed', 'p0', 1, 'boom') },
        'Smoke › /checkout',
      ),
    ).toEqual({ level: 'error', message: 'failed · Smoke › /checkout · boom' });
    expect(
      describeEvent({
        type: 'test_finished',
        testId: 't',
        result: result('flaky', 'p1', 1),
      })?.level,
    ).toBe('warn');
    expect(
      describeEvent({
        type: 'page_discovered',
        url: 'http://localhost:5173/a?b=1',
        status: 200,
        errors: 1,
      }),
    ).toEqual({ level: 'warn', message: 'page /a?b=1 200 · 1 error' });
    expect(describeEvent({ type: 'service_status', service: 'api', status: 'failed' })?.level).toBe(
      'error',
    );
  });
});

describe('project names', () => {
  it('uses the folder name, or the host of an attach URL without a folder', () => {
    expect(folderName('D:\\work\\shop\\')).toBe('shop');
    expect(folderName('/home/me/app')).toBe('app');
    expect(projectNameOf({ kind: 'attach', url: 'http://localhost:3000/x' })).toBe(
      'localhost:3000',
    );
    expect(projectNameOf({ kind: 'attach', url: 'http://x', projectPath: 'C:\\p\\site' })).toBe(
      'site',
    );
  });
});

describe('parseRunNotification', () => {
  const event = { type: 'log', level: 'info', message: 'hi' };

  it('reads nested and flat envelopes', () => {
    expect(parseRunNotification('engine.event', { runId: 'r', event })).toEqual({
      runId: 'r',
      event,
    });
    expect(parseRunNotification('engine.event', { runId: 'r', ...event })?.event.type).toBe('log');
  });

  it('ignores other methods, missing run ids and unknown event types', () => {
    expect(parseRunNotification('engine.other', { runId: 'r', event })).toBeUndefined();
    expect(parseRunNotification('engine.event', { event })).toBeUndefined();
    expect(
      parseRunNotification('engine.event', {
        runId: 'r',
        event: { type: 'llm_token', token: 'x' },
      }),
    ).toBeUndefined();
    expect(parseRunNotification('engine.event', null)).toBeUndefined();
  });
});
