// History diff between two runs of one project (SPEC §3.4, PHASES Phase 3). Specs are matched by
// their DB id, not by slug or revision, so a spec that was healed between the runs is still the
// same spec; each side shows the revision that run actually executed.

import { asc, eq, inArray } from 'drizzle-orm';
import type {
  HistoryDiff,
  HistoryDiffEntry,
  RunSpecOutcome,
  TestResultStatus,
} from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { runs, specRevisions, testResults, testSpecs } from '../db/schema.js';

/** One spec's outcome in a run. */
export interface RunSpecResult {
  readonly specId: string;
  readonly slug: string;
  readonly outcome: RunSpecOutcome;
}

/** When a run holds several results for one spec, the most severe one represents it. */
const SEVERITY: Record<TestResultStatus, number> = {
  skipped: 0,
  passed: 1,
  flaky: 2,
  timeout: 3,
  failed: 3,
};

function isFailure(outcome: RunSpecOutcome | null): boolean {
  return outcome !== null && (outcome.status === 'failed' || outcome.status === 'timeout');
}

/**
 * The outcome of every spec that ran in `runId`, keyed by spec id, with the revision each result
 * executed. Runs keep their revisions after later heals or edits (revisions are immutable, SPEC §6).
 */
export function runSpecResults(
  service: DatabaseService,
  runId: string,
): Map<string, RunSpecResult> {
  const rows = service.db
    .select({
      resultId: testResults.id,
      status: testResults.status,
      healed: testResults.healed,
      specRevisionId: specRevisions.id,
      revision: specRevisions.revision,
      specId: testSpecs.id,
      slug: testSpecs.slug,
    })
    .from(testResults)
    .innerJoin(specRevisions, eq(specRevisions.id, testResults.specRevisionId))
    .innerJoin(testSpecs, eq(testSpecs.id, specRevisions.specId))
    .where(eq(testResults.runId, runId))
    .orderBy(asc(testResults.id))
    .all();
  const bySpec = new Map<string, RunSpecResult>();
  for (const row of rows) {
    const seen = bySpec.get(row.specId);
    if (seen !== undefined && SEVERITY[seen.outcome.status] >= SEVERITY[row.status]) continue;
    bySpec.set(row.specId, {
      specId: row.specId,
      slug: row.slug,
      outcome: {
        resultId: row.resultId,
        specRevisionId: row.specRevisionId,
        revision: row.revision,
        status: row.status,
        healed: row.healed,
      },
    });
  }
  return bySpec;
}

/**
 * Compares two runs of the same project: `fixed` (failed before, passes or is flaky now),
 * `newFailures` (fails now, did not fail before, including specs that did not run before),
 * `stillFailing` (fails in both) and `newlyFlaky` (flaky now, not before). `failed` and `timeout`
 * both count as failing.
 */
export function diffRuns(
  service: DatabaseService,
  beforeRunId: string,
  afterRunId: string,
): HistoryDiff {
  const found = service.db
    .select({ id: runs.id, projectId: runs.projectId })
    .from(runs)
    .where(inArray(runs.id, [beforeRunId, afterRunId]))
    .all();
  for (const id of [beforeRunId, afterRunId]) {
    if (!found.some((run) => run.id === id)) throw new Error(`Unknown run ${id}`);
  }
  if (new Set(found.map((run) => run.projectId)).size > 1) {
    throw new Error('A History diff compares two runs of the same project');
  }

  const before = runSpecResults(service, beforeRunId);
  const after = runSpecResults(service, afterRunId);
  const diff: HistoryDiff = {
    beforeRunId,
    afterRunId,
    fixed: [],
    newFailures: [],
    stillFailing: [],
    newlyFlaky: [],
  };
  const specIds = [...new Set([...before.keys(), ...after.keys()])];
  const entries = specIds.map((specId): HistoryDiffEntry => {
    const a = before.get(specId);
    const b = after.get(specId);
    return {
      specId,
      slug: (b ?? a)?.slug ?? '',
      before: a?.outcome ?? null,
      after: b?.outcome ?? null,
    };
  });
  entries.sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
  for (const entry of entries) {
    const failedBefore = isFailure(entry.before);
    if (isFailure(entry.after)) {
      (failedBefore ? diff.stillFailing : diff.newFailures).push(entry);
    } else if (
      failedBefore &&
      (entry.after?.status === 'passed' || entry.after?.status === 'flaky')
    ) {
      diff.fixed.push(entry);
    }
    if (entry.after?.status === 'flaky' && entry.before?.status !== 'flaky') {
      diff.newlyFlaky.push(entry);
    }
  }
  return diff;
}
