import { describe, expect, it } from 'vitest';
import type { HistoryDiff, RunDetail, RunListItem } from '../src/engine/history-types';
import {
  comparePair,
  mergeRuns,
  modelCallsOf,
  resultsByTestId,
  revisionLine,
  runEndNote,
  runStateFromDetail,
  toggleSelection,
  unchangedCount,
} from '../src/ui/history-view';

function run(id: string, startedAt: number, extra: Partial<RunListItem> = {}): RunListItem {
  return {
    id,
    projectId: 'p',
    projectName: 'shop',
    target: { kind: 'managed', url: null },
    mode: 'quick',
    status: 'completed',
    phase: 'done',
    startedAt,
    finishedAt: startedAt + 60_000,
    partial: false,
    score: null,
    tests: { total: 10, passed: 10, failed: 0, flaky: 0, skipped: 0, timeout: 0, healed: 0 },
    findings: { total: 0, critical: 0, high: 0, medium: 0, low: 0 },
    ...extra,
  };
}

const outcome = (revision: number) => ({
  resultId: `r${String(revision)}`,
  specRevisionId: `s-${String(revision)}`,
  revision,
  status: 'failed' as const,
  healed: false,
});

describe('run selection', () => {
  it('keeps at most two runs, dropping the one picked first', () => {
    expect(toggleSelection([], 'a')).toEqual(['a']);
    expect(toggleSelection(['a', 'b'], 'c')).toEqual(['b', 'c']);
    expect(toggleSelection(['a', 'b'], 'a')).toEqual(['b']);
  });

  it('orders the pair by start time: the earlier run is "before"', () => {
    const runs = [run('42', 200), run('41', 100)];
    expect(comparePair(['42', '41'], runs)?.map((entry) => entry.id)).toEqual(['41', '42']);
    expect(comparePair(['42'], runs)).toBeNull();
  });

  it('merges stored runs with the renderer’s own, stored ones winning, newest first', () => {
    const merged = mergeRuns(
      [run('2', 20, { projectName: 'stored' })],
      [run('2', 20), run('3', 30)],
    );
    expect(merged.map((entry) => entry.id)).toEqual(['3', '2']);
    expect(merged[1]?.projectName).toBe('stored');
  });
});

describe('diff lines', () => {
  it('names the revision each run executed', () => {
    const entry = { specId: 's', slug: 's', before: outcome(3), after: outcome(4) };
    expect(revisionLine(entry, '#41', '#42')).toBe('#41 rev 3 → #42 rev 4');
    expect(revisionLine({ ...entry, after: outcome(3) }, '#41', '#42')).toBe('rev 3 in both runs');
    expect(revisionLine({ ...entry, before: null }, '#41', '#42')).toBe(
      '#42 rev 4 · did not run in #41',
    );
  });

  it('counts unchanged specs once, even when a spec is in two groups', () => {
    const entry = { specId: 'a', slug: 'a', before: outcome(1), after: outcome(1) };
    const diff: HistoryDiff = {
      beforeRunId: '1',
      afterRunId: '2',
      fixed: [entry],
      newFailures: [],
      stillFailing: [],
      newlyFlaky: [entry],
    };
    expect(unchangedCount(diff, 10)).toBe(9);
  });

  it('describes partial and failed runs', () => {
    expect(runEndNote(run('1', 0, { partial: true, endReason: 'app failed to start' }))).toEqual({
      text: 'Partial · app failed to start',
      tone: 'warn',
    });
    expect(runEndNote(run('1', 0, { status: 'cancelled' }))?.tone).toBe('muted');
    expect(runEndNote(run('1', 0))).toBeNull();
  });

  it('reads model calls from stored metrics defensively', () => {
    expect(modelCallsOf({ llmCalls: { plan: 1, generate: 2, x: 'y' } })).toBe(3);
    expect(modelCallsOf(null)).toBeNull();
    expect(modelCallsOf({})).toBeNull();
  });
});

describe('stored runs in RunView', () => {
  const detail: RunDetail = {
    summary: run('35', 1000, { partial: true, endReason: 'app failed to start' }),
    origins: [],
    metrics: {},
    pages: [],
    results: [
      {
        id: 'r35-a',
        specId: 's',
        slug: 'smoke-1',
        title: 'Smoke › /',
        origin: 'smoke',
        specStatus: 'kept',
        revisionId: 's-1',
        revision: 1,
        currentRevision: true,
        status: 'passed',
        attempts: 1,
        durationMs: 900,
        failedStepIndex: null,
        errorMessage: null,
        healed: true,
        healPending: true,
        findings: 0,
        priority: 'p0',
      },
    ],
    findingsBySource: {},
  };

  it('turns a stored run into a read-only run state', () => {
    const state = runStateFromDetail(detail);
    expect(state.status).toBe('completed');
    expect(state.partial).toBe(true);
    expect(state.tests[0]).toMatchObject({
      id: 'smoke-1',
      heal: 'pending',
      resultId: 'r35-a',
      priority: 'p0',
    });
    expect(state.summary?.diagnosis).toEqual(['app failed to start']);
  });

  it('finds stored results by the live events’ test id', () => {
    expect(resultsByTestId(detail).get('smoke-1')?.id).toBe('r35-a');
    expect(resultsByTestId(null).size).toBe(0);
  });
});
