// Persistence of a run (SPEC §6): the run row, its events, pages, smoke specs with their immutable
// revisions, results and evidence. Callers pass values that have already passed the redactor
// (SPEC §11.1); this module only writes them.

import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type {
  AiRun,
  AxeStatus,
  AxeViolation,
  EvidenceKind,
  EvidenceOwnerKind,
  Finding,
  RunEventType,
  RunMode,
  RunPhase,
  RunStatus,
  RunTarget,
  ScannerSummary,
  SpecStatus,
  TestResultStatus,
  TestSpec,
} from '@verdict/shared';
import { TestSpecSchema } from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { normaliseOrigin } from '../network/origin-set.js';
import {
  aiRuns,
  evidence,
  findings,
  pages,
  projects,
  runEvents,
  runs,
  specRevisions,
  testResults,
  testSpecs,
} from '../db/schema.js';

/** A crawled page as stored in `pages` (SPEC §6); values are redacted. */
export interface PageRecord {
  readonly url: string;
  readonly documentStatus: number | null;
  readonly pageErrors: number;
  readonly consoleErrors: number;
  readonly httpErrorResponses: number;
  readonly transportFailures: number;
  readonly axeStatus: AxeStatus;
  readonly axeViolations: readonly AxeViolation[];
  readonly lcpMs: number | null;
  readonly cls: number | null;
  readonly ttfbMs: number | null;
  readonly screenshotPath: string | null;
}

/** A test result as stored in `test_results`; values are redacted. */
export interface ResultRecord {
  readonly status: TestResultStatus;
  readonly durationMs: number | null;
  readonly failedStepIndex: number | null;
  readonly errorMessage: string | null;
  readonly actionHistory: readonly unknown[];
}

export interface EvidenceRecord {
  readonly kind: EvidenceKind;
  readonly pathOrJson: string;
}

/** A kept or retired spec of the project. */
export interface LifecycleSpec {
  readonly slug: string;
  readonly status: SpecStatus;
  readonly spec: TestSpec;
}

export interface RunRecordInput {
  readonly id: string;
  readonly projectId: string | null;
  readonly target: RunTarget;
  readonly mode: RunMode;
  readonly startedAt: number;
}

export interface RunFinish {
  readonly status: RunStatus;
  readonly phase: RunPhase;
  readonly finishedAt: number;
  readonly partial: boolean;
  readonly score: unknown;
  readonly metrics: unknown;
  /** What SCANNING did (`runs.scanner_json`); omitted or null: the run did not scan. */
  readonly scanner?: ScannerSummary | null;
}

export class RunStore {
  private readonly service: DatabaseService;

  constructor(service: DatabaseService) {
    this.service = service;
  }

  private get db() {
    return this.service.db;
  }

  /** Returns the project row for a canonical path, creating it when missing. */
  ensureProject(path: string, name: string, now: number): { id: string; fingerprint: string } {
    const existing = this.db
      .select({ id: projects.id, fingerprint: projects.fingerprint })
      .from(projects)
      .where(eq(projects.path, path))
      .get();
    if (existing !== undefined) return existing;
    const id = randomUUID();
    this.db
      .insert(projects)
      .values({ id, path, name, fingerprint: '', createdAt: now })
      .onConflictDoNothing()
      .run();
    const row = this.db
      .select({ id: projects.id, fingerprint: projects.fingerprint })
      .from(projects)
      .where(eq(projects.path, path))
      .get();
    return row ?? { id, fingerprint: '' };
  }

  projectFingerprint(path: string): string | undefined {
    return this.db
      .select({ fingerprint: projects.fingerprint })
      .from(projects)
      .where(eq(projects.path, path))
      .get()?.fingerprint;
  }

  /** Persists the launch plan per project (SPEC §4.6) and the run time. */
  updateProject(projectId: string, values: { launchPlan?: unknown; lastRunAt: number }): void {
    this.db
      .update(projects)
      .set({
        lastRunAt: values.lastRunAt,
        ...(values.launchPlan === undefined
          ? {}
          : { launchPlanJson: JSON.stringify(values.launchPlan) }),
      })
      .where(eq(projects.id, projectId))
      .run();
  }

  createRun(input: RunRecordInput): void {
    this.db
      .insert(runs)
      .values({
        id: input.id,
        projectId: input.projectId,
        targetJson: JSON.stringify(input.target),
        originsJson: '[]',
        mode: input.mode,
        status: 'running',
        phase: 'idle',
        startedAt: input.startedAt,
        finishedAt: null,
        partial: false,
        scoreJson: null,
        metricsJson: null,
      })
      .run();
  }

  setProject(runId: string, projectId: string): void {
    this.db.update(runs).set({ projectId }).where(eq(runs.id, runId)).run();
  }

  setPhase(runId: string, phase: RunPhase): void {
    this.db.update(runs).set({ phase }).where(eq(runs.id, runId)).run();
  }

  /** The execution entry comes first for export. All other verified origins follow it. */
  setOrigins(runId: string, origins: readonly string[], entryUrl?: string): void {
    const entry = entryUrl === undefined ? undefined : normaliseOrigin(entryUrl);
    const ordered =
      entry !== undefined && origins.includes(entry)
        ? [entry, ...origins.filter((origin) => origin !== entry)]
        : origins;
    this.db
      .update(runs)
      .set({ originsJson: JSON.stringify(ordered) })
      .where(eq(runs.id, runId))
      .run();
  }

  /** `payloadJson` is the redacted event. */
  appendEvent(runId: string, ts: number, type: RunEventType, payloadJson: string): void {
    this.db.insert(runEvents).values({ runId, ts, type, payloadJson }).run();
  }

  insertPage(runId: string, page: PageRecord): string {
    const id = randomUUID();
    this.db
      .insert(pages)
      .values({
        id,
        runId,
        url: page.url,
        documentStatus: page.documentStatus,
        pageErrors: page.pageErrors,
        consoleErrors: page.consoleErrors,
        httpErrorResponses: page.httpErrorResponses,
        transportFailures: page.transportFailures,
        axeStatus: page.axeStatus,
        axeViolations: JSON.stringify(page.axeViolations),
        lcpMs: page.lcpMs,
        cls: page.cls,
        ttfbMs: page.ttfbMs,
        screenshotPath: page.screenshotPath,
      })
      .run();
    return id;
  }

  /**
   * Upserts the spec by `(project, slug)` and returns the revision to execute. A new immutable
   * revision is created only when the steps differ from the current one (SPEC §6).
   */
  recordSpec(projectId: string, spec: TestSpec, runId: string, now: number): string {
    const specJson = JSON.stringify(spec);
    return this.service.transaction((tx) => {
      let row = tx
        .select({ id: testSpecs.id, current: testSpecs.currentRevisionId })
        .from(testSpecs)
        .where(and(eq(testSpecs.projectId, projectId), eq(testSpecs.slug, spec.slug)))
        .get();
      if (row === undefined) {
        const id = randomUUID();
        tx.insert(testSpecs)
          .values({
            id,
            projectId,
            slug: spec.slug,
            origin: spec.origin,
            status: 'active',
            currentRevisionId: null,
            createdRunId: runId,
            healedCount: 0,
            pendingHealJson: null,
          })
          .run();
        row = { id, current: null };
      }
      const latest = tx
        .select({
          id: specRevisions.id,
          revision: specRevisions.revision,
          json: specRevisions.specJson,
        })
        .from(specRevisions)
        .where(eq(specRevisions.specId, row.id))
        .orderBy(desc(specRevisions.revision))
        .get();
      if (latest?.json === specJson && row.current === latest.id) {
        return latest.id;
      }
      const revisionId = randomUUID();
      tx.insert(specRevisions)
        .values({
          id: revisionId,
          specId: row.id,
          revision: (latest?.revision ?? 0) + 1,
          specJson,
          reason: latest === undefined ? 'created' : 'edited',
          createdRunId: runId,
          createdAt: now,
        })
        .run();
      tx.update(testSpecs)
        .set({ currentRevisionId: revisionId })
        .where(eq(testSpecs.id, row.id))
        .run();
      return revisionId;
    });
  }

  /**
   * The kept and retired specs of a project at their current revision (redacted, as stored), for
   * admission: a new spec must not run under the identity of one of them (SPEC §3.4).
   */
  lifecycleSpecs(projectId: string): LifecycleSpec[] {
    return this.service.db
      .select({ slug: testSpecs.slug, status: testSpecs.status, json: specRevisions.specJson })
      .from(testSpecs)
      .innerJoin(specRevisions, eq(specRevisions.id, testSpecs.currentRevisionId))
      .where(
        and(eq(testSpecs.projectId, projectId), inArray(testSpecs.status, ['kept', 'retired'])),
      )
      .all()
      .flatMap((row) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.json);
        } catch {
          return [];
        }
        const spec = TestSpecSchema.safeParse(parsed);
        return spec.success ? [{ slug: row.slug, status: row.status, spec: spec.data }] : [];
      });
  }

  insertResult(runId: string, revisionId: string, result: ResultRecord): string {
    const id = randomUUID();
    this.db
      .insert(testResults)
      .values({
        id,
        runId,
        specRevisionId: revisionId,
        status: result.status,
        attempts: 1,
        durationMs: result.durationMs === null ? null : Math.round(result.durationMs),
        failedStepIndex: result.failedStepIndex,
        errorMessage: result.errorMessage,
        actionHistoryJson: JSON.stringify(result.actionHistory),
        healed: false,
        healJson: null,
      })
      .run();
    return id;
  }

  /** Returns the evidence ids in the order of `items`. */
  insertEvidence(
    runId: string,
    ownerKind: EvidenceOwnerKind,
    ownerId: string,
    items: readonly EvidenceRecord[],
  ): string[] {
    const ids: string[] = [];
    for (const item of items) {
      const id = randomUUID();
      this.db
        .insert(evidence)
        .values({
          id,
          runId,
          ownerKind,
          ownerId,
          kind: item.kind,
          pathOrJson: item.pathOrJson,
        })
        .run();
      ids.push(id);
    }
    return ids;
  }

  /** Persists a (redacted) finding as it was emitted. */
  insertFinding(finding: Finding): void {
    this.db
      .insert(findings)
      .values({
        id: finding.id,
        runId: finding.runId,
        resultId: finding.resultId,
        pageId: finding.pageId,
        source: finding.source,
        severity: finding.severity,
        confidence: finding.confidence,
        category: finding.category,
        title: finding.title,
        observationsJson: JSON.stringify(finding.observations),
        hypothesis: finding.hypothesis,
        recommendation: finding.recommendation,
        reproductionStepsJson: JSON.stringify(finding.reproductionSteps),
        patchDiff: finding.patchDiff,
        patchStatus: finding.patchStatus,
        filesJson: JSON.stringify(finding.files),
        criticJson: JSON.stringify(finding.critic),
        groupKey: finding.groupKey,
        ruleId: finding.ruleId,
        target: finding.target,
        verification: finding.verification ?? null,
      })
      .run();
  }

  finishRun(runId: string, finish: RunFinish): void {
    this.db
      .update(runs)
      .set({
        status: finish.status,
        phase: finish.phase,
        finishedAt: finish.finishedAt,
        partial: finish.partial,
        scoreJson: finish.score === null ? null : JSON.stringify(finish.score),
        metricsJson: JSON.stringify(finish.metrics),
        scannerJson:
          finish.scanner === undefined || finish.scanner === null
            ? null
            : JSON.stringify(finish.scanner),
      })
      .where(eq(runs.id, runId))
      .run();
  }

  /** The most recently started run, or null when there is none. */
  latestRunId(): string | null {
    return (
      this.db
        .select({ id: runs.id })
        .from(runs)
        .orderBy(desc(runs.startedAt), desc(runs.id))
        .limit(1)
        .get()?.id ?? null
    );
  }

  /**
   * The specs a run executed (any origin, at the revision it ran, as stored: redacted), ordered by
   * slug, and the origin they ran against; null for an unknown run. For `verdict export`.
   */
  runSpecs(runId: string): { readonly baseUrl: string | null; readonly specs: TestSpec[] } | null {
    const run = this.db
      .select({ origins: runs.originsJson, target: runs.targetJson })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    if (run === undefined) return null;
    const rows = this.db
      .select({ slug: testSpecs.slug, json: specRevisions.specJson })
      .from(testResults)
      .innerJoin(specRevisions, eq(specRevisions.id, testResults.specRevisionId))
      .innerJoin(testSpecs, eq(testSpecs.id, specRevisions.specId))
      .where(eq(testResults.runId, runId))
      .all();
    const bySlug = new Map<string, TestSpec>();
    for (const row of rows) {
      if (bySlug.has(row.slug)) continue;
      const spec = TestSpecSchema.safeParse(parseJson(row.json));
      if (spec.success) bySlug.set(row.slug, spec.data);
    }
    const specs = [...bySlug.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, spec]) => spec);
    return { baseUrl: runBaseUrl(run.origins, run.target), specs };
  }

  /** One `ai_runs` row (SPEC §3.5): hashes and counters, never prompts or keys. */
  insertAiRun(row: AiRun): void {
    this.db
      .insert(aiRuns)
      .values({ ...row })
      .run();
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The attach URL's origin, or the persisted entry (first verified origin for older runs). */
function runBaseUrl(originsJson: string, targetJson: string): string | null {
  const target = parseJson(targetJson);
  if (typeof target === 'object' && target !== null && 'url' in target) {
    const url = typeof target.url === 'string' ? URL.parse(target.url) : null;
    if (url !== null && (url.protocol === 'http:' || url.protocol === 'https:')) return url.origin;
  }
  const origins = parseJson(originsJson);
  if (!Array.isArray(origins)) return null;
  const first: unknown = origins[0];
  return typeof first === 'string' ? first : null;
}
