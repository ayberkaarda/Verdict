/**
 * Pure rules for History and the run diff: merging stored runs with the renderer's own records,
 * picking the two runs to compare, the diff groups and the revision line of a diff entry.
 */
import type {
  HistoryDiff,
  HistoryDiffEntry,
  RunDetail,
  RunListItem,
  RunResultInfo,
} from '../engine/history-types';
import type { RunTarget } from '../engine/run-events';
import {
  type RunState,
  type TestRow,
  createRunState,
  endReason,
  folderName,
  projectNameOf,
} from '../engine/run-state';
import type { DisplayStatus } from './status-style';

/** A finished run the renderer followed, as a History row (until the engine lists it). */
export function listItemFromRunState(run: RunState): RunListItem {
  const counts = { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, timeout: 0, healed: 0 };
  for (const row of run.tests) {
    counts.total += 1;
    if (row.state === 'running') {
      counts.skipped += 1;
    } else {
      counts[row.state] += 1;
    }
    if (row.heal !== undefined) {
      counts.healed += 1;
    }
  }
  const findings = { total: 0, critical: 0, high: 0, medium: 0, low: 0 };
  for (const finding of run.findings) {
    findings.total += 1;
    findings[finding.severity] += 1;
  }
  const reason = endReason(run);
  return {
    id: run.runId,
    projectId: null,
    projectName: projectNameOf(run.target),
    target:
      run.target.kind === 'attach'
        ? { kind: 'attach', url: run.target.url }
        : { kind: 'managed', url: null },
    mode: run.mode,
    status: run.status,
    phase: run.status === 'running' ? 'running' : 'done',
    startedAt: run.startedAt,
    finishedAt: run.summary === null ? null : run.summary.finishedAt,
    partial: run.partial,
    score: run.score,
    tests: counts,
    findings,
    ...(reason === undefined ? {} : { endReason: reason }),
  };
}

/** Stored runs plus the renderer's own records the engine does not list; newest first. */
export function mergeRuns(
  stored: readonly RunListItem[],
  local: readonly RunListItem[],
): RunListItem[] {
  const ids = new Set(stored.map((run) => run.id));
  return [...stored, ...local.filter((run) => !ids.has(run.id))].sort(
    (a, b) => b.startedAt - a.startedAt,
  );
}

/**
 * Toggles a run in the comparison: at most two are selected; picking a third drops the one that
 * was picked first.
 */
export function toggleSelection(selected: readonly string[], runId: string): string[] {
  if (selected.includes(runId)) {
    return selected.filter((id) => id !== runId);
  }
  return [...selected, runId].slice(-2);
}

/** The two selected runs as `[before, after]` by start time; `null` unless exactly two. */
export function comparePair(
  selected: readonly string[],
  runs: readonly RunListItem[],
): [RunListItem, RunListItem] | null {
  if (selected.length !== 2) {
    return null;
  }
  const picked = selected
    .map((id) => runs.find((run) => run.id === id))
    .filter((run): run is RunListItem => run !== undefined)
    .sort((a, b) => a.startedAt - b.startedAt);
  const [before, after] = picked;
  return before === undefined || after === undefined ? null : [before, after];
}

/** Wall-clock duration of a finished run; `null` while it runs. */
export function runDurationMs(run: RunListItem): number | null {
  return run.finishedAt === null ? null : Math.max(0, run.finishedAt - run.startedAt);
}

/** Model calls from stored run metrics (`llmCalls` by purpose); `null` when absent. */
export function modelCallsOf(metrics: unknown): number | null {
  if (typeof metrics !== 'object' || metrics === null) {
    return null;
  }
  const calls = (metrics as Record<string, unknown>)['llmCalls'];
  if (typeof calls !== 'object' || calls === null) {
    return null;
  }
  return Object.values(calls).reduce<number>(
    (sum, value) => sum + (typeof value === 'number' ? value : 0),
    0,
  );
}

/** A partial or failed run's note under its start time. */
export function runEndNote(
  run: RunListItem,
): { text: string; tone: 'warn' | 'failed' | 'muted' } | null {
  if (run.status === 'cancelled') {
    return { text: 'Cancelled', tone: 'muted' };
  }
  if (run.status === 'failed') {
    return {
      text: run.endReason === undefined ? 'Failed' : `Failed · ${run.endReason}`,
      tone: 'failed',
    };
  }
  if (run.partial) {
    return {
      text: `Partial · ${run.endReason ?? `stopped while ${run.phase.replace('_', ' ')}`}`,
      tone: 'warn',
    };
  }
  return null;
}

export type DiffGroupKey = 'newFailures' | 'fixed' | 'stillFailing' | 'newlyFlaky';

export const DIFF_GROUPS: readonly {
  key: DiffGroupKey;
  label: string;
  status: DisplayStatus;
  count: string;
}[] = [
  { key: 'newFailures', label: 'New failures', status: 'failed', count: 'text-failed' },
  { key: 'fixed', label: 'Fixed', status: 'passed', count: 'text-passed' },
  { key: 'stillFailing', label: 'Still failing', status: 'failed', count: 'text-text' },
  { key: 'newlyFlaky', label: 'Newly flaky', status: 'flaky', count: 'text-flaky' },
];

/** The result a diff entry links to: the later run's, or the earlier one's when it did not run. */
export function entryTarget(
  entry: HistoryDiffEntry,
  diff: HistoryDiff,
): { runId: string; resultId: string } | null {
  if (entry.after !== null) {
    return { runId: diff.afterRunId, resultId: entry.after.resultId };
  }
  if (entry.before !== null) {
    return { runId: diff.beforeRunId, resultId: entry.before.resultId };
  }
  return null;
}

/** "rev 3 in both", "rev 3 → rev 4", "rev 4 · did not run before". */
export function revisionLine(
  entry: HistoryDiffEntry,
  beforeLabel: string,
  afterLabel: string,
): string {
  const { before, after } = entry;
  if (before !== null && after !== null) {
    return before.revision === after.revision
      ? `rev ${String(after.revision)} in both runs`
      : `${beforeLabel} rev ${String(before.revision)} → ${afterLabel} rev ${String(after.revision)}`;
  }
  if (after !== null) {
    return `${afterLabel} rev ${String(after.revision)} · did not run in ${beforeLabel}`;
  }
  if (before !== null) {
    return `${beforeLabel} rev ${String(before.revision)} · did not run in ${afterLabel}`;
  }
  return '';
}

/** Specs whose outcome did not change between the two runs. */
export function unchangedCount(diff: HistoryDiff, afterTotal: number): number {
  const changed = new Set(
    [...diff.fixed, ...diff.newFailures, ...diff.stillFailing, ...diff.newlyFlaky].map(
      (entry) => entry.specId,
    ),
  );
  return Math.max(0, afterTotal - changed.size);
}

/** Results by the `testId` of the run's live events (the spec slug). */
export function resultsByTestId(detail: RunDetail | null): ReadonlyMap<string, RunResultInfo> {
  return new Map((detail?.results ?? []).map((result) => [result.slug, result]));
}

/**
 * A stored run as a RunView state, for runs the renderer did not follow itself. Phases and the
 * live log are not stored, so they stay empty.
 */
export function runStateFromDetail(detail: RunDetail): RunState {
  const { summary } = detail;
  const target: RunTarget =
    summary.target.kind === 'attach' && summary.target.url !== null
      ? { kind: 'attach', url: summary.target.url }
      : { kind: 'managed', projectPath: summary.projectName ?? folderName(summary.id) };
  const base = createRunState({
    runId: summary.id,
    mode: summary.mode,
    target,
    startedAt: summary.startedAt,
  });
  // A stored run keeps no round-by-round record of ADAPTING: leave it unknown, not empty.
  delete base.adaptive;
  const tests: TestRow[] = detail.results.map((result) => {
    const row: TestRow = {
      id: result.slug,
      title: result.title,
      state: result.status,
      attempts: result.attempts,
      resultId: result.id,
    };
    if (result.priority !== undefined) {
      row.priority = result.priority;
    }
    if (result.durationMs !== null) {
      row.durationMs = result.durationMs;
    }
    if (result.errorMessage !== null) {
      row.message = result.errorMessage;
    }
    if (result.healed) {
      row.heal = result.healPending ? 'pending' : 'revision';
    }
    return row;
  });
  const finishedAt = summary.finishedAt ?? summary.startedAt;
  const status = summary.status === 'pending' ? 'running' : summary.status;
  return {
    ...base,
    status,
    partial: summary.partial,
    tests,
    pages: detail.pages.map((page) => ({
      url: page.url,
      status: page.documentStatus ?? 0,
      errors: page.pageErrors,
    })),
    score: summary.score,
    lastEventMs: Math.max(0, finishedAt - summary.startedAt),
    summary:
      status === 'running'
        ? null
        : {
            runId: summary.id,
            status,
            partial: summary.partial,
            partialReason: null,
            mode: summary.mode,
            target,
            startedAt: summary.startedAt,
            finishedAt,
            pages: [],
            tests: {
              total: summary.tests.total,
              passed: summary.tests.passed,
              failed: summary.tests.failed,
              flaky: summary.tests.flaky,
              skipped: summary.tests.skipped,
              timeout: summary.tests.timeout,
            },
            score: summary.score,
            diagnosis: summary.endReason === undefined ? [] : [summary.endReason],
            error: null,
            ...(detail.scanner === null || detail.scanner === undefined
              ? {}
              : { scanner: detail.scanner }),
          },
  };
}
