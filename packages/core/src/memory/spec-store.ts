// Regression memory (SPEC §3.4, §6, §9.2): the kept/retired lifecycle of `test_specs`, immutable
// `spec_revisions`, results with their `locator_fingerprints`, and pending heals.
//
// Lifecycle rules (evaluated by `recordResult` after every result, inside its transaction):
// - Promotion: an `active` spec that passed (or was flaky) in at least `keepAfterPassedRuns`
//   distinct runs becomes `kept` (reason `passed_runs`). Default N = 1.
// - Retirement on failures: a spec that is not retired and whose latest `retireAfterFailedRuns`
//   runs all failed or timed out becomes `retired` (reason `consecutive_failures`). Runs in which
//   the spec was only skipped neither count nor break the streak. Default K = 5, so a kept spec
//   that catches a real regression keeps reporting it for several runs before it stops being
//   scheduled; History keeps every result either way.
// - Retirement on a vanished route: `retireMissingRoutes` retires every non-retired spec whose
//   current revision navigates (`goto`) to a path the caller reports as gone (reason `route_gone`).
// - `retired` is sticky: only an explicit `promoteToKept` brings a spec back.
// Every transition is appended to `spec_status_changes`; revisions are never updated (a trigger in
// migration 0002 refuses it), so results keep pointing at what they really executed.

import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  ElementFingerprintSchema,
  SpecRevisionSchema,
  SpecStatusChangeSchema,
  TestResultSchema,
  TestSpecSchema,
  type ElementFingerprint,
  type HistoryDiff,
  type Locator,
  type SpecStatus,
  type SpecStatusChange,
  type SpecStatusChangeReason,
  type Step,
  type TestResultStatus,
  type TestSpec,
  type TestSpecRecord,
} from '@verdict/shared';
import type { DatabaseService, VerdictDb, VerdictTx } from '../db/database.js';
import {
  locatorFingerprintMapper,
  specRevisionMapper,
  specStatusChangeMapper,
  testResultMapper,
  testSpecMapper,
} from '../db/mappers/index.js';
import {
  locatorFingerprints,
  runs,
  specRevisions,
  specStatusChanges,
  testResults,
  testSpecs,
} from '../db/schema.js';
import { diffRuns } from './history-diff.js';
import {
  PendingHealSchema,
  ResultHealSchema,
  type HealedStep,
  type HealRouting,
  type KeptSpec,
  type PendingHeal,
  type ResultInput,
  type SpecIdentity,
  type ResultFingerprint,
  type StoredRevision,
} from './types.js';

/** A connection or an open transaction. */
type Db = VerdictDb | VerdictTx;

export interface SpecStoreOptions {
  /** N: distinct passing runs after which an active spec is kept (≥ 1, default 1). */
  readonly keepAfterPassedRuns?: number;
  /** K: consecutive failing runs after which a spec is retired (≥ 1, default 5). */
  readonly retireAfterFailedRuns?: number;
  readonly now?: () => number;
}

export const DEFAULT_KEEP_AFTER_PASSED_RUNS = 1;
export const DEFAULT_RETIRE_AFTER_FAILED_RUNS = 5;

/** Statuses that count as a pass for lifecycle and fingerprints (flaky passed on retry, §9.1). */
const PASSING: readonly TestResultStatus[] = ['passed', 'flaky'];
const FAILING: readonly TestResultStatus[] = ['failed', 'timeout'];
const PRIORITY_RANK = { p0: 0, p1: 1, p2: 2 } as const;

/**
 * Thrown when a heal decision does not match the stored pending heal: `revision` when the spec has
 * moved past the heal's base revision, `replaced` when another heal (or base revision) took the
 * place of the one the caller reviewed.
 */
export class StaleHealError extends Error {
  readonly reason: 'revision' | 'replaced';

  constructor(specId: string, reason: 'revision' | 'replaced' = 'revision') {
    super(
      reason === 'revision'
        ? `Pending heal of spec ${specId} was made for an older revision`
        : `Pending heal of spec ${specId} is not the one that was reviewed`,
    );
    this.name = 'StaleHealError';
    this.reason = reason;
  }
}

/** Thrown when a heal decision names a spec without a pending heal (or no spec at all). */
export class HealNotPendingError extends Error {
  constructor(specId: string) {
    super(`Spec ${specId} has no pending heal`);
    this.name = 'HealNotPendingError';
  }
}

/** The pending heal a decision was made on, checked inside the decision's transaction. */
export interface ExpectedHeal {
  /** The result that reported the heal. */
  readonly resultId: string;
  /** The revision the heal applies to, when the caller knows it. */
  readonly baseRevisionId?: string;
}

export interface RecordedResult {
  readonly resultId: string;
  /** The lifecycle transition this result caused, if any. */
  readonly statusChange: SpecStatusChange | null;
  /** Set when a passing result reported healed steps. */
  readonly heal: HealRouting | null;
}

function positiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be an integer ≥ 1, got ${String(value)}`);
  }
  return value;
}

/** JSON with sorted object keys, for structural comparison of steps and locators. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : v,
  );
}

function parseSpec(json: string, revisionId: string): TestSpec {
  const parsed = TestSpecSchema.safeParse(JSON.parse(json));
  if (!parsed.success) {
    throw new Error(`Spec revision ${revisionId} does not hold a valid TestSpec`);
  }
  return parsed.data;
}

function stepTarget(step: Step | undefined): Locator | undefined {
  return step !== undefined && 'target' in step ? step.target : undefined;
}

/** Applies healed locators to a spec; each old locator must match the step it replaces. */
function applyHealedSteps(spec: TestSpec, healed: readonly HealedStep[]): TestSpec {
  const steps = [...spec.steps];
  for (const change of healed) {
    const step = steps[change.stepIndex];
    const target = stepTarget(step);
    if (step === undefined || target === undefined) {
      throw new Error(`Healed step ${String(change.stepIndex)} has no locator`);
    }
    if (canonical(target) !== canonical(change.oldLocator)) {
      throw new Error(`Healed step ${String(change.stepIndex)} does not match its old locator`);
    }
    steps[change.stepIndex] = { ...step, target: change.newLocator } as Step;
  }
  return TestSpecSchema.parse({ ...spec, steps });
}

export class SpecStore {
  private readonly service: DatabaseService;
  private readonly keepAfter: number;
  private readonly retireAfter: number;
  private readonly now: () => number;

  constructor(service: DatabaseService, options: SpecStoreOptions = {}) {
    this.service = service;
    this.keepAfter = positiveInt(
      options.keepAfterPassedRuns ?? DEFAULT_KEEP_AFTER_PASSED_RUNS,
      'keepAfterPassedRuns',
    );
    this.retireAfter = positiveInt(
      options.retireAfterFailedRuns ?? DEFAULT_RETIRE_AFTER_FAILED_RUNS,
      'retireAfterFailedRuns',
    );
    this.now = options.now ?? Date.now;
  }

  // ---------------------------------------------------------------------------------------------
  // Scheduling and generator seeding

  /**
   * Kept specs of a project at their current revision, in scheduling order: priority (p0 first),
   * then the longest-kept first, then slug. A new run executes these before any new spec.
   */
  keptSpecsFor(projectId: string): KeptSpec[] {
    const keptAt = sql<number | null>`(select max(${specStatusChanges.createdAt})
      from ${specStatusChanges}
      where ${specStatusChanges.specId} = ${testSpecs.id} and ${specStatusChanges.toStatus} = 'kept')`;
    const rows = this.service.db
      .select({
        specId: testSpecs.id,
        slug: testSpecs.slug,
        origin: testSpecs.origin,
        pendingHealJson: testSpecs.pendingHealJson,
        revisionId: specRevisions.id,
        revision: specRevisions.revision,
        specJson: specRevisions.specJson,
        keptAt,
      })
      .from(testSpecs)
      .innerJoin(specRevisions, eq(specRevisions.id, testSpecs.currentRevisionId))
      .where(and(eq(testSpecs.projectId, projectId), eq(testSpecs.status, 'kept')))
      .all();
    const specs = rows.map((row): KeptSpec => ({
      specId: row.specId,
      slug: row.slug,
      origin: row.origin,
      revisionId: row.revisionId,
      revision: row.revision,
      spec: parseSpec(row.specJson, row.revisionId),
      keptAt: row.keptAt,
      pendingHeal: row.pendingHealJson === null ? null : parsePendingHeal(row.pendingHealJson),
    }));
    return specs.sort(
      (a, b) =>
        PRIORITY_RANK[a.spec.priority] - PRIORITY_RANK[b.spec.priority] ||
        (a.keptAt ?? 0) - (b.keptAt ?? 0) ||
        (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0),
    );
  }

  /**
   * Slugs, titles and steps of the project's kept specs, for the generator prompt (`existing`) and
   * `SpecValidator`'s `existingSpecs`, so that new specs do not duplicate them (SPEC §3.4).
   */
  keptIdentities(projectId: string): SpecIdentity[] {
    return this.keptSpecsFor(projectId).map(({ spec }) => ({
      slug: spec.slug,
      title: spec.title,
      steps: spec.steps,
    }));
  }

  // ---------------------------------------------------------------------------------------------
  // Results

  /**
   * Persists one result of `runId` for the revision it executed, the fingerprints of its steps
   * when it passed, routes a reported heal (SPEC §9.2), and applies the lifecycle rules.
   * Fingerprints of a result that did not pass are not stored (SPEC §5.2: passing results only).
   */
  recordResult(
    runId: string,
    specRevisionId: string,
    result: ResultInput,
    fingerprints: readonly ResultFingerprint[] = [],
  ): RecordedResult {
    const passed = PASSING.includes(result.status);
    const healedSteps = result.healedSteps ?? [];
    const heal = healedSteps.length > 0 ? ResultHealSchema.parse({ steps: healedSteps }) : null;
    const checkedFingerprints = passed
      ? fingerprints.map((f) => ({
          stepIndex: f.stepIndex,
          fingerprint: ElementFingerprintSchema.parse(f.fingerprint),
        }))
      : [];
    const now = this.now();
    return this.service.transaction((tx) => {
      const revision = this.revisionRow(tx, specRevisionId);
      const spec = this.specRow(tx, revision.specId);
      const run = tx
        .select({ projectId: runs.projectId })
        .from(runs)
        .where(eq(runs.id, runId))
        .get();
      if (run === undefined) throw new Error(`Unknown run ${runId}`);
      if (run.projectId !== spec.projectId) {
        throw new Error(`Run ${runId} does not belong to the project of spec ${spec.id}`);
      }
      const steps = parseSpec(revision.specJson, revision.id).steps;
      for (const f of checkedFingerprints) {
        if (!Number.isInteger(f.stepIndex) || stepTarget(steps[f.stepIndex]) === undefined) {
          throw new RangeError(`Step ${String(f.stepIndex)} of the revision has no locator`);
        }
      }

      const resultId = randomUUID();
      const value = TestResultSchema.parse({
        id: resultId,
        runId,
        specRevisionId,
        status: result.status,
        attempts: result.attempts ?? 1,
        durationMs: result.durationMs === null ? null : Math.round(result.durationMs),
        failedStepIndex: result.failedStepIndex,
        errorMessage: result.errorMessage,
        actionHistory: JSON.parse(JSON.stringify(result.actionHistory)) as unknown,
        healed: heal !== null,
        heal,
      });
      tx.insert(testResults).values(testResultMapper.toRow(value)).run();
      for (const f of checkedFingerprints) {
        tx.insert(locatorFingerprints)
          .values(
            locatorFingerprintMapper.toRow({
              id: randomUUID(),
              specRevisionId,
              resultId,
              stepIndex: f.stepIndex,
              fingerprint: f.fingerprint,
              createdAt: now,
            }),
          )
          .run();
      }

      let healOutcome: HealRouting | null = null;
      if (heal !== null && passed) {
        healOutcome = this.routeHeal(tx, spec, revision.id, runId, resultId, heal.steps, now);
      }
      const statusChange = this.applyLifecycle(tx, spec.id, runId, result.status, now);
      return { resultId, statusChange, heal: healOutcome };
    });
  }

  /**
   * The fingerprint self-heal starts from (SPEC §9.2): the most recent one recorded for this
   * revision and step, or, when this revision has none for the step, the most recent one of its
   * predecessor revisions as long as the step is unchanged between them.
   */
  fingerprintFor(specRevisionId: string, stepIndex: number): ElementFingerprint | null {
    const db = this.service.db;
    let revision = this.revisionRow(db, specRevisionId);
    const step = canonical(parseSpec(revision.specJson, revision.id).steps[stepIndex] ?? null);
    for (;;) {
      const row = db
        .select({ json: locatorFingerprints.fingerprintJson })
        .from(locatorFingerprints)
        .where(
          and(
            eq(locatorFingerprints.specRevisionId, revision.id),
            eq(locatorFingerprints.stepIndex, stepIndex),
          ),
        )
        .orderBy(desc(locatorFingerprints.createdAt))
        .get();
      if (row !== undefined) return ElementFingerprintSchema.parse(JSON.parse(row.json));
      const previous = db
        .select()
        .from(specRevisions)
        .where(
          and(
            eq(specRevisions.specId, revision.specId),
            eq(specRevisions.revision, revision.revision - 1),
          ),
        )
        .get();
      if (previous === undefined) return null;
      const previousStep = parseSpec(previous.specJson, previous.id).steps[stepIndex];
      if (canonical(previousStep ?? null) !== step) return null;
      revision = previous;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle

  /** Moves a spec to `kept` (reason `manual` unless given). Returns null when it already is. */
  promoteToKept(
    specId: string,
    options: { readonly runId?: string; readonly reason?: SpecStatusChangeReason } = {},
  ): SpecStatusChange | null {
    return this.service.transaction((tx) =>
      this.changeStatus(
        tx,
        specId,
        'kept',
        options.reason ?? 'manual',
        options.runId ?? null,
        this.now(),
      ),
    );
  }

  /** Moves a spec to `retired`. Returns null when it already is. */
  retire(
    specId: string,
    reason: 'route_gone' | 'consecutive_failures' | 'manual',
    runId: string | null = null,
  ): SpecStatusChange | null {
    return this.service.transaction((tx) =>
      this.changeStatus(tx, specId, 'retired', reason, runId, this.now()),
    );
  }

  /**
   * Retires every non-retired spec of the project whose current revision navigates to a path for
   * which `routeExists` returns false (reason `route_gone`). `routeExists` receives each `goto`
   * path as written in the spec.
   */
  retireMissingRoutes(
    projectId: string,
    routeExists: (path: string) => boolean,
    runId: string | null = null,
  ): SpecStatusChange[] {
    const now = this.now();
    return this.service.transaction((tx) => {
      const rows = tx
        .select({
          specId: testSpecs.id,
          revisionId: specRevisions.id,
          json: specRevisions.specJson,
        })
        .from(testSpecs)
        .innerJoin(specRevisions, eq(specRevisions.id, testSpecs.currentRevisionId))
        .where(and(eq(testSpecs.projectId, projectId), ne(testSpecs.status, 'retired')))
        .orderBy(asc(testSpecs.slug))
        .all();
      const changes: SpecStatusChange[] = [];
      for (const row of rows) {
        const gone = parseSpec(row.json, row.revisionId).steps.some(
          (step) => step.action === 'goto' && !routeExists(step.path),
        );
        if (!gone) continue;
        const change = this.changeStatus(tx, row.specId, 'retired', 'route_gone', runId, now);
        if (change !== null) changes.push(change);
      }
      return changes;
    });
  }

  /** The spec's lifecycle transitions, oldest first. */
  statusChanges(specId: string): SpecStatusChange[] {
    return this.service.db
      .select()
      .from(specStatusChanges)
      .where(eq(specStatusChanges.specId, specId))
      .orderBy(asc(specStatusChanges.createdAt), asc(specStatusChanges.id))
      .all()
      .map((row) => specStatusChangeMapper.fromRow(row));
  }

  spec(specId: string): TestSpecRecord {
    return testSpecMapper.fromRow(this.specRow(this.service.db, specId));
  }

  // ---------------------------------------------------------------------------------------------
  // Revisions and heals

  /**
   * Creates the next immutable revision of a spec and makes it current. `heal` records an approved
   * heal (`heal_approved`, counted in `healed_count`); `edit` a manual edit (`edited`), which also
   * drops a pending heal made for the previous revision. Slug and origin cannot change.
   */
  newRevision(
    specId: string,
    spec: TestSpec,
    reason: 'heal' | 'edit',
    runId: string | null = null,
  ): StoredRevision {
    const parsed = TestSpecSchema.parse(spec);
    return this.service.transaction((tx) =>
      this.insertRevision(tx, specId, parsed, reason, runId, this.now()),
    );
  }

  revision(revisionId: string): StoredRevision {
    return toStoredRevision(this.revisionRow(this.service.db, revisionId));
  }

  /** Every revision of a spec, oldest first. */
  revisions(specId: string): StoredRevision[] {
    return this.service.db
      .select()
      .from(specRevisions)
      .where(eq(specRevisions.specId, specId))
      .orderBy(asc(specRevisions.revision))
      .all()
      .map(toStoredRevision);
  }

  pendingHeal(specId: string): PendingHeal | null {
    const json = this.specRow(this.service.db, specId).pendingHealJson;
    return json === null ? null : parsePendingHeal(json);
  }

  /**
   * Turns the pending heal into a new immutable revision (`heal_approved`) and clears it. Earlier
   * results keep the revision they executed; the next run gets the new one from `keptSpecsFor`.
   * Throws {@link StaleHealError} when the spec has moved past the heal's base revision, or when
   * `expected` names another heal than the stored one; {@link HealNotPendingError} when there is
   * none. The check and the change happen in one `BEGIN IMMEDIATE` transaction, so no other
   * connection can replace the heal in between.
   */
  approveHeal(
    specId: string,
    runId: string | null = null,
    expected?: ExpectedHeal,
  ): StoredRevision {
    const now = this.now();
    return this.immediate((tx) => {
      const pending = this.expectedPending(tx, specId, expected);
      const row = this.specRow(tx, specId);
      if (row.currentRevisionId !== pending.baseRevisionId) throw new StaleHealError(specId);
      const base = this.revisionRow(tx, pending.baseRevisionId);
      const healed = applyHealedSteps(parseSpec(base.specJson, base.id), pending.steps);
      return this.insertRevision(tx, specId, healed, 'heal', runId, now);
    });
  }

  /**
   * Drops the pending heal; the spec keeps its current revision. Returns whether one existed.
   * With `expected`, only that heal is dropped: {@link StaleHealError} when another one took its
   * place, {@link HealNotPendingError} when there is none.
   */
  rejectHeal(specId: string, expected?: ExpectedHeal): boolean {
    return this.immediate((tx) => {
      if (expected === undefined) {
        if (this.specRow(tx, specId).pendingHealJson === null) return false;
      } else {
        this.expectedPending(tx, specId, expected);
      }
      tx.update(testSpecs).set({ pendingHealJson: null }).where(eq(testSpecs.id, specId)).run();
      return true;
    });
  }

  /** History diff between two runs of one project (see `diffRuns`). */
  diffRuns(beforeRunId: string, afterRunId: string): HistoryDiff {
    return diffRuns(this.service, beforeRunId, afterRunId);
  }

  // ---------------------------------------------------------------------------------------------
  // Internals

  /** A `BEGIN IMMEDIATE` transaction: the write lock is taken before anything is read. */
  private immediate<T>(fn: (tx: VerdictTx) => T): T {
    return this.service.db.transaction(fn, { behavior: 'immediate' });
  }

  /** The stored pending heal, which must be the expected one when `expected` is given. */
  private expectedPending(tx: Db, specId: string, expected: ExpectedHeal | undefined): PendingHeal {
    const row = tx
      .select({ pendingHealJson: testSpecs.pendingHealJson })
      .from(testSpecs)
      .where(eq(testSpecs.id, specId))
      .get();
    if (row?.pendingHealJson == null) throw new HealNotPendingError(specId);
    const pending = parsePendingHeal(row.pendingHealJson);
    if (
      expected !== undefined &&
      (pending.resultId !== expected.resultId ||
        (expected.baseRevisionId !== undefined &&
          pending.baseRevisionId !== expected.baseRevisionId))
    ) {
      throw new StaleHealError(specId, 'replaced');
    }
    return pending;
  }

  private specRow(tx: Db, specId: string): typeof testSpecs.$inferSelect {
    const row = tx.select().from(testSpecs).where(eq(testSpecs.id, specId)).get();
    if (row === undefined) throw new Error(`Unknown spec ${specId}`);
    return row;
  }

  private revisionRow(tx: Db, revisionId: string): typeof specRevisions.$inferSelect {
    const row = tx.select().from(specRevisions).where(eq(specRevisions.id, revisionId)).get();
    if (row === undefined) throw new Error(`Unknown spec revision ${revisionId}`);
    return row;
  }

  private insertRevision(
    tx: VerdictTx,
    specId: string,
    spec: TestSpec,
    reason: 'heal' | 'edit',
    runId: string | null,
    now: number,
  ): StoredRevision {
    const row = this.specRow(tx, specId);
    if (spec.slug !== row.slug) throw new Error(`A revision cannot change the slug of ${row.slug}`);
    if (spec.origin !== row.origin) {
      throw new Error(`A revision cannot change the origin of ${row.slug}`);
    }
    const latest = tx
      .select({ revision: specRevisions.revision })
      .from(specRevisions)
      .where(eq(specRevisions.specId, specId))
      .orderBy(desc(specRevisions.revision))
      .get();
    const value = SpecRevisionSchema.parse({
      id: randomUUID(),
      specId,
      revision: (latest?.revision ?? 0) + 1,
      spec,
      reason: reason === 'heal' ? 'heal_approved' : 'edited',
      createdRunId: runId,
      createdAt: now,
    });
    tx.insert(specRevisions).values(specRevisionMapper.toRow(value)).run();
    tx.update(testSpecs)
      .set({
        currentRevisionId: value.id,
        pendingHealJson: null,
        healedCount: reason === 'heal' ? row.healedCount + 1 : row.healedCount,
      })
      .where(eq(testSpecs.id, specId))
      .run();
    return { ...value, spec };
  }

  private routeHeal(
    tx: VerdictTx,
    spec: typeof testSpecs.$inferSelect,
    revisionId: string,
    runId: string,
    resultId: string,
    steps: readonly HealedStep[],
    now: number,
  ): HealRouting {
    const createdNow =
      (spec.origin === 'llm' || spec.origin === 'adaptive') &&
      spec.createdRunId === runId &&
      spec.status !== 'kept' &&
      spec.currentRevisionId === revisionId;
    if (createdNow) {
      const base = this.revisionRow(tx, revisionId);
      const healed = applyHealedSteps(parseSpec(base.specJson, base.id), steps);
      const stored = this.insertRevision(tx, spec.id, healed, 'heal', runId, now);
      return { kind: 'revision', revisionId: stored.id, revision: stored.revision };
    }
    const pendingHeal = PendingHealSchema.parse({
      baseRevisionId: revisionId,
      runId,
      resultId,
      steps,
      createdAt: now,
    });
    tx.update(testSpecs)
      .set({ pendingHealJson: JSON.stringify(pendingHeal) })
      .where(eq(testSpecs.id, spec.id))
      .run();
    return { kind: 'pending', pendingHeal };
  }

  private applyLifecycle(
    tx: VerdictTx,
    specId: string,
    runId: string,
    status: TestResultStatus,
    now: number,
  ): SpecStatusChange | null {
    const current = this.specRow(tx, specId).status;
    if (PASSING.includes(status)) {
      if (current !== 'active') return null;
      const passedRuns = tx
        .select({ n: sql<number>`count(distinct ${testResults.runId})` })
        .from(testResults)
        .innerJoin(specRevisions, eq(specRevisions.id, testResults.specRevisionId))
        .where(and(eq(specRevisions.specId, specId), inArray(testResults.status, [...PASSING])))
        .get();
      if ((passedRuns?.n ?? 0) < this.keepAfter) return null;
      return this.changeStatus(tx, specId, 'kept', 'passed_runs', runId, now);
    }
    if (!FAILING.includes(status) || current === 'retired') return null;
    if (this.consecutiveFailedRuns(tx, specId) < this.retireAfter) return null;
    return this.changeStatus(tx, specId, 'retired', 'consecutive_failures', runId, now);
  }

  /** Latest runs (by start time) in which the spec failed, up to the first one it passed in. */
  private consecutiveFailedRuns(tx: VerdictTx, specId: string): number {
    const rows = tx
      .select({ runId: testResults.runId, status: testResults.status })
      .from(testResults)
      .innerJoin(specRevisions, eq(specRevisions.id, testResults.specRevisionId))
      .innerJoin(runs, eq(runs.id, testResults.runId))
      .where(eq(specRevisions.specId, specId))
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .all();
    const outcomes = new Map<string, 'pass' | 'fail' | 'skip'>();
    for (const row of rows) {
      const outcome = PASSING.includes(row.status)
        ? 'pass'
        : FAILING.includes(row.status)
          ? 'fail'
          : 'skip';
      const seen = outcomes.get(row.runId);
      if (seen === 'pass') continue;
      if (seen === undefined || seen === 'skip' || outcome === 'pass') {
        outcomes.set(row.runId, outcome);
      }
    }
    let failed = 0;
    for (const outcome of outcomes.values()) {
      if (outcome === 'pass') break;
      if (outcome === 'fail') failed += 1;
    }
    return failed;
  }

  private changeStatus(
    tx: VerdictTx,
    specId: string,
    to: SpecStatus,
    reason: SpecStatusChangeReason,
    runId: string | null,
    now: number,
  ): SpecStatusChange | null {
    const from = this.specRow(tx, specId).status;
    if (from === to) return null;
    const change = SpecStatusChangeSchema.parse({
      id: randomUUID(),
      specId,
      fromStatus: from,
      toStatus: to,
      reason,
      runId,
      createdAt: now,
    });
    tx.update(testSpecs).set({ status: to }).where(eq(testSpecs.id, specId)).run();
    tx.insert(specStatusChanges).values(specStatusChangeMapper.toRow(change)).run();
    return change;
  }
}

function parsePendingHeal(json: string): PendingHeal {
  return PendingHealSchema.parse(JSON.parse(json));
}

function toStoredRevision(row: typeof specRevisions.$inferSelect): StoredRevision {
  return {
    id: row.id,
    specId: row.specId,
    revision: row.revision,
    spec: parseSpec(row.specJson, row.id),
    reason: row.reason,
    createdRunId: row.createdRunId,
    createdAt: row.createdAt,
  };
}
