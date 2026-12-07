import { isDeepStrictEqual } from 'node:util';
import { asc, eq, sql } from 'drizzle-orm';
import { TestSpecSchema, type TestPriority } from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import {
  findingMapper,
  pageMapper,
  runMapper,
  specRevisionMapper,
  testResultMapper,
} from '../db/mappers/index.js';
import { findings, pages, runs, specRevisions, testResults } from '../db/schema.js';
import { securityScoreInput } from './security-score-input.js';
import {
  computeHealthScore,
  type HealthScore,
  type ScoreInput,
  type ScoreSecurityInput,
} from './scorer.js';

/** The stored score equals the computed one; a score stored without a breakdown (older runs) is
 * compared on its sub-scores and notes only. */
function sameSubScores(computed: HealthScore, stored: unknown): boolean {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return false;
  if ('breakdown' in stored) return isDeepStrictEqual(computed, stored);
  const plain: Record<string, unknown> = { ...computed };
  delete plain['breakdown'];
  return isDeepStrictEqual(plain, stored);
}

/** Rebuilds the scorer input of a stored run; `null` for an unknown run. */
export function storedScoreInput(db: DatabaseService, runId: string): ScoreInput | null {
  const runRow = db.db.select().from(runs).where(eq(runs.id, runId)).get();
  if (runRow === undefined) return null;
  const run = runMapper.fromRow(runRow);

  const tests = db.db
    .select({ result: testResults, revision: specRevisions })
    .from(testResults)
    .innerJoin(specRevisions, eq(specRevisions.id, testResults.specRevisionId))
    .where(eq(testResults.runId, runId))
    .orderBy(asc(sql`${testResults}.rowid`))
    .all()
    .map(({ result, revision }) => {
      const spec = TestSpecSchema.safeParse(specRevisionMapper.fromRow(revision).spec);
      const priority: TestPriority = spec.success ? spec.data.priority : 'p2';
      return { priority, status: testResultMapper.fromRow(result).status };
    });

  const pageRows = db.db
    .select()
    .from(pages)
    .where(eq(pages.runId, runId))
    .orderBy(asc(sql`rowid`))
    .all()
    .map((row) => {
      const page = pageMapper.fromRow(row);
      return {
        id: page.id,
        pageError: page.pageErrors > 0,
        axeStatus: page.axeStatus,
        axeViolations: page.axeViolations.map(({ ruleId, impact }) => ({ ruleId, impact })),
      };
    });

  const stored = db.db
    .select()
    .from(findings)
    .where(eq(findings.runId, runId))
    .orderBy(asc(sql`rowid`))
    .all()
    .map((row) => findingMapper.fromRow(row));

  const base = { tests, pages: pageRows };
  let security: ScoreSecurityInput | undefined;
  if (run.mode === 'quick') {
    // Quick never scans: three weights.
    security = undefined;
  } else if (run.scanner !== undefined && run.scanner !== null) {
    security = securityScoreInput(stored, run.scanner);
  } else if (run.score !== null && sameSubScores(computeHealthScore(base), run.score)) {
    // Compatibility: a Standard or Deep run stored before the scanner existed has a score the
    // three-weight formula reproduces exactly; it keeps that behaviour.
    security = undefined;
  } else {
    // A scanning mode that never persisted a scanner summary (interrupted): security is n/a and
    // the four weights renormalise.
    security = { completed: false, findings: [] };
  }
  return { ...base, ...(security === undefined ? {} : { security }) };
}

/** Recomputes a stored run's health score from its rows; `null` for an unknown run. */
export function computeStoredRunScore(db: DatabaseService, runId: string): HealthScore | null {
  const input = storedScoreInput(db, runId);
  return input === null ? null : computeHealthScore(input);
}
