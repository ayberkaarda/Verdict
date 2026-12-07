// Run history for front ends (SPEC §6, §8.6, §9.2): the runs list, run detail, findings, failure
// bundles, evidence content, pending heals and the History diff. Everything is read through the
// schema and row mappers, and heals change only through the SpecStore. Every response passes the
// redactor again, and none carries an absolute path: evidence is addressed by id within its run
// and named relative to the run folder.

import { and, asc, desc, eq, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ActionHistoryEntryInfoSchema,
  RunScoreSchema,
  TestSpecSchema,
  type ActionHistoryEntryInfo,
  type BundleFinding,
  type BundleLocation,
  type BundleStep,
  type CriticSummary,
  type EvidenceIndexEntry,
  type EvidenceKind,
  type EvidenceReadResult,
  type FailureBundle,
  type Finding,
  type FindingCounts,
  type FindingInfo,
  type FindingSource,
  type HealDecisionResult,
  type JsonValue,
  type PendingHealInfo,
  type RunDetail,
  type RunDiffResult,
  type RunExport,
  type RunListItem,
  type RunPageInfo,
  type RunResultInfo,
  type RunTestCounts,
  type Severity,
  type TestSpec,
} from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import {
  evidenceMapper,
  findingMapper,
  pageMapper,
  runMapper,
  specRevisionMapper,
  testResultMapper,
  type EvidenceRow,
} from '../db/mappers/index.js';
import {
  evidence,
  findings,
  pages,
  projects,
  runs,
  specRevisions,
  testResults,
  testSpecs,
} from '../db/schema.js';
import {
  HealNotPendingError,
  PendingHealSchema,
  SpecStore,
  StaleHealError,
  type ExpectedHeal,
  type PendingHeal,
} from '../memory/index.js';
import { evidenceName, isInlineEvidence } from '../report/evidence-names.js';
import { exportRun, targetInfo } from '../report/json-export.js';
import { redactValue } from '../report/redact.js';
import type { Redactor } from '../security/redactor.js';
import type { EvidenceFiles } from './evidence-files.js';

/** Largest text returned by `engine.evidence.read`, in characters, after redaction. */
export const EVIDENCE_TEXT_MAX_CHARS = 256 * 1024;
/** Bytes of a text evidence file read (and redacted as a whole) before it is cut. */
export const EVIDENCE_TEXT_READ_BYTES = 1024 * 1024;
/** Largest screenshot returned as base64. */
export const EVIDENCE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Largest stack evidence file read for locations. */
const STACK_READ_BYTES = 256 * 1024;

const IMAGE_KINDS: ReadonlySet<EvidenceKind> = new Set(['screenshot', 'visual_diff']);
const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface RunHistoryOptions {
  readonly db: DatabaseService;
  /** The redactor every response passes through (patterns plus the engine's known secrets). */
  readonly redactor: () => Redactor;
  /** Evidence files below the data directory; without it no file evidence can be read. */
  readonly files?: EvidenceFiles;
  readonly engineVersion: string;
  readonly now?: () => number;
}

export interface RunListQuery {
  readonly projectId?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** A workspace-relative path: no root, drive, `..` component or NUL. */
function isRelativePath(path: string): boolean {
  if (path.length === 0 || path.includes('\0')) return false;
  if (/^[\\/]/.test(path) || /^[A-Za-z]:/.test(path) || path.startsWith('~')) return false;
  return !path.split(/[\\/]/).includes('..');
}

function parseSpec(json: JsonValue): TestSpec | null {
  const parsed = TestSpecSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

function emptyTests(): RunTestCounts {
  return { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, timeout: 0, healed: 0 };
}

function emptyFindings(): FindingCounts {
  return { total: 0, critical: 0, high: 0, medium: 0, low: 0 };
}

function bySeverity(a: Finding, b: Finding): number {
  return (
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    b.confidence - a.confidence ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

const CriticJsonSchema = z.object({
  files: z.object({ dropped: z.array(z.unknown()).optional() }).optional(),
  observations: z.object({ dropped: z.array(z.unknown()).optional() }).optional(),
  patch: z
    .object({
      reason: z.string().optional(),
      files: z
        .array(
          z.object({
            file: z.string().nullable().optional(),
            status: z.enum(['applies', 'does_not_apply', 'rejected']),
            reason: z.string().optional(),
            hunks: z.int().nonnegative().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  confidence: z
    .object({
      original: z.number().optional(),
      final: z.number().optional(),
      adjustments: z.array(z.string()).optional(),
    })
    .optional(),
});

/**
 * The analysis document failure analysis stores in `findings.critic_json`: the critic report is
 * its `critic` member (null without a workspace), the ranked mapped locations its `locations`,
 * whose `evidenceId` is a bundle id that `evidenceMap` turns into a stored evidence id.
 */
const AnalysisDocumentSchema = z.object({
  analysis: z.string(),
  critic: z.unknown().optional(),
  locations: z.array(z.unknown()).optional(),
  evidenceMap: z.record(z.string(), z.string()).optional(),
});

/**
 * The critic report (SPEC §8.5) as the bundle shows it; null when the finding has none. Reads the
 * analysis document's `critic` member, and a bare critic report as older rows store it.
 */
function criticSummary(stored: JsonValue): CriticSummary | null {
  const document = AnalysisDocumentSchema.safeParse(stored);
  const critic = document.success ? document.data.critic : stored;
  if (critic === undefined || critic === null) return null;
  const parsed = CriticJsonSchema.safeParse(critic);
  if (!parsed.success) return null;
  const { files, observations, patch, confidence } = parsed.data;
  if (patch === undefined && confidence === undefined && files === undefined) return null;
  return {
    patchReason: patch?.reason ?? null,
    files: (patch?.files ?? []).map((file) => ({
      file: file.file != null && isRelativePath(file.file) ? file.file : null,
      status: file.status,
      reason: file.reason ?? null,
      hunks: file.hunks ?? 0,
    })),
    droppedFiles: files?.dropped?.length ?? 0,
    droppedObservations: observations?.dropped?.length ?? 0,
    confidence: {
      original: confidence?.original ?? null,
      final: confidence?.final ?? null,
      adjustments: confidence?.adjustments ?? [],
    },
  };
}

const StoredLocationSchema = z.object({
  file: z.string(),
  line: z.int().positive(),
  column: z.int().nonnegative(),
  source: z.enum(['browser', 'server']).optional(),
  evidenceId: z.string().optional(),
});

/** A `stack` evidence row as failure analysis stores it: the stack and the locations it maps to. */
const StackRowSchema = z.object({ locations: z.array(z.unknown()) });

/**
 * Locations parsed from stored items; `evidenceId` turns each item's own evidence id into the
 * stored evidence id the bundle names (null when it names none).
 */
function parseLocations(
  items: readonly unknown[],
  evidenceId: (stored: string | undefined) => string | null,
): BundleLocation[] {
  const locations: BundleLocation[] = [];
  for (const item of items) {
    const parsed = StoredLocationSchema.safeParse(item);
    if (!parsed.success || !isRelativePath(parsed.data.file)) continue;
    locations.push({
      file: parsed.data.file,
      line: parsed.data.line,
      column: parsed.data.column,
      source: parsed.data.source ?? null,
      evidenceId: evidenceId(parsed.data.evidenceId),
    });
  }
  return locations;
}

/**
 * Mapped locations of a `stack` evidence row (SPEC §8.3): `{ locations: [...] }` as failure
 * analysis writes it, or one location object or a list as older rows store it. The row itself is
 * the evidence carrying the stack.
 */
function stackRowLocations(value: unknown, rowId: string): BundleLocation[] {
  const row = StackRowSchema.safeParse(value);
  const items = row.success ? row.data.locations : Array.isArray(value) ? value : [value];
  return parseLocations(items, () => rowId);
}

/**
 * Mapped locations of a finding's analysis document, ranked best first. Browser stacks are mapped
 * only here (their stack is the `page_error`/`console` evidence, not a `stack` row). A location's
 * evidence id is kept only when it resolves to evidence of the bundle.
 */
function findingLocations(
  stored: JsonValue,
  bundleEvidence: ReadonlySet<string>,
): BundleLocation[] {
  const document = AnalysisDocumentSchema.safeParse(stored);
  if (!document.success || document.data.locations === undefined) return [];
  const evidenceMap = document.data.evidenceMap ?? {};
  return parseLocations(document.data.locations, (id) => {
    if (id === undefined) return null;
    const mapped = Object.hasOwn(evidenceMap, id) ? evidenceMap[id] : id;
    return mapped !== undefined && bundleEvidence.has(mapped) ? mapped : null;
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function imageType(bytes: Buffer): 'image/jpeg' | 'image/png' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= png.length && png.every((byte, index) => bytes[index] === byte)) {
    return 'image/png';
  }
  return null;
}

/** Splits `<specId>:<resultId>`. */
function parseHealId(healId: string): { specId: string; resultId: string } | null {
  const [specId, resultId, ...rest] = healId.split(':');
  if (specId === undefined || resultId === undefined || rest.length > 0) return null;
  return SAFE_ID.test(specId) && SAFE_ID.test(resultId) ? { specId, resultId } : null;
}

function notFound(message: string): EvidenceReadResult {
  return { ok: false, code: 'not_found', message };
}

export class RunHistory {
  private readonly service: DatabaseService;
  private readonly redactor: () => Redactor;
  private readonly files: EvidenceFiles | undefined;
  private readonly engineVersion: string;
  private readonly now: () => number;
  private readonly specs: SpecStore;

  constructor(options: RunHistoryOptions) {
    this.service = options.db;
    this.redactor = options.redactor;
    this.files = options.files;
    this.engineVersion = options.engineVersion;
    this.now = options.now ?? Date.now;
    this.specs = new SpecStore(options.db, { now: this.now });
  }

  private get db() {
    return this.service.db;
  }

  private redact<T>(value: T): T {
    return redactValue(value, this.redactor());
  }

  // ---------------------------------------------------------------------------------------------
  // Runs

  /** Runs newest first; the cursor is `<startedAt>:<runId>` of the last run of the previous page. */
  listRuns(query: RunListQuery): { runs: RunListItem[]; nextCursor: string | null } {
    const conditions = [];
    if (query.projectId !== undefined) conditions.push(eq(runs.projectId, query.projectId));
    if (query.cursor !== undefined) {
      const at = query.cursor.indexOf(':');
      const startedAt = Number(query.cursor.slice(0, at));
      const id = query.cursor.slice(at + 1);
      if (at < 1 || !Number.isSafeInteger(startedAt) || !SAFE_ID.test(id)) {
        throw new Error('invalid runs cursor');
      }
      conditions.push(
        or(lt(runs.startedAt, startedAt), and(eq(runs.startedAt, startedAt), lt(runs.id, id))),
      );
    }
    const rows = this.db
      .select()
      .from(runs)
      .where(conditions.length === 0 ? undefined : and(...conditions))
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .limit(query.limit + 1)
      .all();
    const page = rows.slice(0, query.limit);
    const items = this.summaries(page);
    const last = page.at(-1);
    const nextCursor =
      rows.length > query.limit && last !== undefined
        ? `${String(last.startedAt)}:${last.id}`
        : null;
    return this.redact({ runs: items, nextCursor });
  }

  private summaries(rows: readonly (typeof runs.$inferSelect)[]): RunListItem[] {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const tests = new Map<string, RunTestCounts>();
    for (const row of this.db
      .select({
        runId: testResults.runId,
        status: testResults.status,
        healed: testResults.healed,
        n: sql<number>`count(*)`,
      })
      .from(testResults)
      .where(inArray(testResults.runId, ids))
      .groupBy(testResults.runId, testResults.status, testResults.healed)
      .all()) {
      const counts = tests.get(row.runId) ?? emptyTests();
      counts.total += row.n;
      counts[row.status] += row.n;
      if (row.healed) counts.healed += row.n;
      tests.set(row.runId, counts);
    }
    const found = new Map<string, FindingCounts>();
    for (const row of this.db
      .select({ runId: findings.runId, severity: findings.severity, n: sql<number>`count(*)` })
      .from(findings)
      .where(inArray(findings.runId, ids))
      .groupBy(findings.runId, findings.severity)
      .all()) {
      const counts = found.get(row.runId) ?? emptyFindings();
      counts.total += row.n;
      counts[row.severity] += row.n;
      found.set(row.runId, counts);
    }
    const projectIds = [
      ...new Set(rows.flatMap((row) => (row.projectId === null ? [] : [row.projectId]))),
    ];
    const names = new Map(
      projectIds.length === 0
        ? []
        : this.db
            .select({ id: projects.id, name: projects.name })
            .from(projects)
            .where(inArray(projects.id, projectIds))
            .all()
            .map((project) => [project.id, project.name] as const),
    );
    return rows.map((row) => {
      const run = runMapper.fromRow(row);
      const score = RunScoreSchema.safeParse(run.score);
      return {
        id: run.id,
        projectId: run.projectId,
        projectName: run.projectId === null ? null : (names.get(run.projectId) ?? null),
        target: targetInfo(run.target),
        mode: run.mode,
        status: run.status,
        phase: run.phase,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        partial: run.partial,
        score: score.success ? score.data : null,
        tests: tests.get(run.id) ?? emptyTests(),
        findings: found.get(run.id) ?? emptyFindings(),
      };
    });
  }

  /** One run with its pages and results; `null` for an unknown run. */
  getRun(runId: string): RunDetail | null {
    const row = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (row === undefined) return null;
    const [summary] = this.summaries([row]);
    if (summary === undefined) return null;
    const run = runMapper.fromRow(row);

    const screenshots = new Map(
      this.db
        .select({ id: evidence.id, ownerId: evidence.ownerId })
        .from(evidence)
        .where(
          and(
            eq(evidence.runId, runId),
            eq(evidence.ownerKind, 'page'),
            eq(evidence.kind, 'screenshot'),
          ),
        )
        .orderBy(asc(sql`rowid`))
        .all()
        .map((item) => [item.ownerId, item.id] as const),
    );
    const pageInfos: RunPageInfo[] = this.db
      .select()
      .from(pages)
      .where(eq(pages.runId, runId))
      .orderBy(asc(sql`rowid`))
      .all()
      .map((pageRow) => {
        const page = pageMapper.fromRow(pageRow);
        return {
          id: page.id,
          url: page.url,
          documentStatus: page.documentStatus,
          pageErrors: page.pageErrors,
          consoleErrors: page.consoleErrors,
          httpErrorResponses: page.httpErrorResponses,
          transportFailures: page.transportFailures,
          axeStatus: page.axeStatus,
          axeViolations: page.axeViolations.length,
          lcpMs: page.lcpMs,
          cls: page.cls,
          ttfbMs: page.ttfbMs,
          screenshotEvidenceId: screenshots.get(page.id) ?? null,
        };
      });

    const findingRows = this.db
      .select({ resultId: findings.resultId, source: findings.source })
      .from(findings)
      .where(eq(findings.runId, runId))
      .all();
    const perResult = new Map<string, number>();
    const bySource: Partial<Record<FindingSource, number>> = {};
    for (const finding of findingRows) {
      bySource[finding.source] = (bySource[finding.source] ?? 0) + 1;
      if (finding.resultId !== null) {
        perResult.set(finding.resultId, (perResult.get(finding.resultId) ?? 0) + 1);
      }
    }

    const results: RunResultInfo[] = this.db
      .select({ result: testResults, revision: specRevisions, spec: testSpecs })
      .from(testResults)
      .innerJoin(specRevisions, eq(specRevisions.id, testResults.specRevisionId))
      .innerJoin(testSpecs, eq(testSpecs.id, specRevisions.specId))
      .where(eq(testResults.runId, runId))
      .orderBy(asc(sql`${testResults}.rowid`))
      .all()
      .map(({ result: resultRow, revision: revisionRow, spec }) => {
        const result = testResultMapper.fromRow(resultRow);
        const revision = specRevisionMapper.fromRow(revisionRow);
        const pending = this.pendingOf(spec.pendingHealJson);
        return {
          id: result.id,
          specId: spec.id,
          slug: spec.slug,
          title: parseSpec(revision.spec)?.title ?? spec.slug,
          origin: spec.origin,
          specStatus: spec.status,
          revisionId: revision.id,
          revision: revision.revision,
          currentRevision: spec.currentRevisionId === revision.id,
          status: result.status,
          attempts: result.attempts,
          durationMs: result.durationMs,
          failedStepIndex: result.failedStepIndex,
          errorMessage: result.errorMessage,
          healed: result.healed,
          healPending: pending?.resultId === result.id,
          findings: perResult.get(result.id) ?? 0,
        };
      });

    return this.redact({
      summary,
      origins: run.origins,
      metrics: run.metrics,
      pages: pageInfos,
      results,
      findingsBySource: bySource,
      ...(run.scanner === undefined || run.scanner === null ? {} : { scanner: run.scanner }),
    });
  }

  /** History diff between two runs of one project (SPEC §3.4). */
  diff(beforeRunId: string, afterRunId: string): RunDiffResult {
    const found = this.db
      .select({ id: runs.id, projectId: runs.projectId })
      .from(runs)
      .where(inArray(runs.id, [beforeRunId, afterRunId]))
      .all();
    for (const id of [beforeRunId, afterRunId]) {
      if (!found.some((run) => run.id === id)) {
        return { ok: false, code: 'not_found', message: `Unknown run ${id}` };
      }
    }
    if (new Set(found.map((run) => run.projectId)).size > 1) {
      return {
        ok: false,
        code: 'different_projects',
        message: 'A History diff compares two runs of the same project',
      };
    }
    return this.redact({ ok: true, diff: this.specs.diffRuns(beforeRunId, afterRunId) });
  }

  /** The redacted JSON export of a run (SPEC §6); `null` for an unknown run. */
  export(runId: string): RunExport | null {
    return exportRun(this.service, runId, {
      redactor: this.redactor(),
      engineVersion: this.engineVersion,
      now: this.now(),
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Findings and bundles

  private findingInfos(rows: readonly Finding[], runId: string): FindingInfo[] {
    const resultIds = [...new Set(rows.flatMap((f) => (f.resultId === null ? [] : [f.resultId])))];
    const slugs = new Map(
      resultIds.length === 0
        ? []
        : this.db
            .select({ id: testResults.id, slug: testSpecs.slug })
            .from(testResults)
            .innerJoin(specRevisions, eq(specRevisions.id, testResults.specRevisionId))
            .innerJoin(testSpecs, eq(testSpecs.id, specRevisions.specId))
            .where(inArray(testResults.id, resultIds))
            .all()
            .map((row) => [row.id, row.slug] as const),
    );
    const urls = new Map(
      this.db
        .select({ id: pages.id, url: pages.url })
        .from(pages)
        .where(eq(pages.runId, runId))
        .all()
        .map((row) => [row.id, row.url] as const),
    );
    return [...rows].sort(bySeverity).map((finding) => ({
      id: finding.id,
      resultId: finding.resultId,
      pageId: finding.pageId,
      source: finding.source,
      severity: finding.severity,
      confidence: finding.confidence,
      category: finding.category,
      title: finding.title,
      observations: finding.observations,
      hypothesis: finding.hypothesis,
      recommendation: finding.recommendation,
      reproductionSteps: finding.reproductionSteps,
      patchStatus: finding.patchStatus,
      hasPatch: finding.patchDiff !== null && finding.patchStatus !== 'rejected',
      files: finding.files.filter(isRelativePath),
      ruleId: finding.ruleId,
      target: finding.target,
      ...(finding.verification === undefined || finding.verification === null
        ? {}
        : { verification: finding.verification }),
      specSlug: finding.resultId === null ? null : (slugs.get(finding.resultId) ?? null),
      pageUrl: finding.pageId === null ? null : (urls.get(finding.pageId) ?? null),
    }));
  }

  /** Findings of a run, most severe first. */
  listFindings(runId: string): { findings: FindingInfo[] } {
    const rows = this.db
      .select()
      .from(findings)
      .where(eq(findings.runId, runId))
      .all()
      .map((row) => findingMapper.fromRow(row));
    return this.redact({ findings: this.findingInfos(rows, runId) });
  }

  /** The failure bundle of one result (SPEC §8.6); `null` for an unknown result. */
  async bundle(resultId: string): Promise<FailureBundle | null> {
    const row = this.db
      .select({ result: testResults, revision: specRevisions, spec: testSpecs })
      .from(testResults)
      .innerJoin(specRevisions, eq(specRevisions.id, testResults.specRevisionId))
      .innerJoin(testSpecs, eq(testSpecs.id, specRevisions.specId))
      .where(eq(testResults.id, resultId))
      .get();
    if (row === undefined) return null;
    const result = testResultMapper.fromRow(row.result);
    const revision = specRevisionMapper.fromRow(row.revision);
    const spec = parseSpec(revision.spec);
    const runId = result.runId;

    const steps: BundleStep[] = (spec?.steps ?? []).map((step, index) => ({
      index,
      action: step.action,
      step: step as JsonValue,
    }));
    const actionHistory: ActionHistoryEntryInfo[] = result.actionHistory.flatMap((entry) => {
      const parsed = ActionHistoryEntryInfoSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
    const failing = result.failedStepIndex === null ? undefined : steps[result.failedStepIndex];

    const findingRows = this.db
      .select()
      .from(findings)
      .where(eq(findings.resultId, resultId))
      .all()
      .map((findingRow) => findingMapper.fromRow(findingRow));
    const infos = this.findingInfos(findingRows, runId);
    const byId = new Map(findingRows.map((finding) => [finding.id, finding]));
    const bundleFindings: BundleFinding[] = infos.map((info) => {
      const finding = byId.get(info.id);
      const patch =
        finding?.patchDiff != null && finding.patchStatus !== 'rejected' ? finding.patchDiff : null;
      return {
        ...info,
        patch,
        critic: finding === undefined ? null : criticSummary(finding.critic),
      };
    });

    const findingIds = findingRows.map((finding) => finding.id);
    const evidenceRows = this.db
      .select()
      .from(evidence)
      .where(
        and(
          eq(evidence.runId, runId),
          or(
            and(eq(evidence.ownerKind, 'result'), eq(evidence.ownerId, resultId)),
            findingIds.length === 0
              ? undefined
              : and(eq(evidence.ownerKind, 'finding'), inArray(evidence.ownerId, findingIds)),
          ),
        ),
      )
      .orderBy(asc(sql`rowid`))
      .all();
    const index: EvidenceIndexEntry[] = [];
    const bundleEvidence = new Set(evidenceRows.map((item) => item.id));
    // The findings' ranked locations first, then those of stack rows no finding names.
    const locations: BundleLocation[] = findingRows.flatMap((finding) =>
      findingLocations(finding.critic, bundleEvidence),
    );
    for (const item of evidenceRows) {
      index.push(await this.indexEntry(item));
      if (item.kind === 'stack') locations.push(...(await this.stackLocations(item)));
    }
    const unique = [
      ...new Map(
        locations.map((location) => [
          `${location.file}:${String(location.line)}:${String(location.column)}`,
          location,
        ]),
      ).values(),
    ];
    const screenshot = index.find((entry) => entry.kind === 'screenshot' && entry.available);

    return this.redact({
      runId,
      resultId,
      result: {
        status: result.status,
        attempts: result.attempts,
        durationMs: result.durationMs,
        failedStepIndex: result.failedStepIndex,
        errorMessage: result.errorMessage,
        healed: result.healed,
        heal: result.heal,
      },
      spec: {
        specId: row.spec.id,
        slug: row.spec.slug,
        title: spec?.title ?? row.spec.slug,
        origin: row.spec.origin,
        status: row.spec.status,
        revisionId: revision.id,
        revision: revision.revision,
        reason: revision.reason,
        currentRevisionId: row.spec.currentRevisionId,
        steps,
      },
      actionHistory,
      failingStep: failing === undefined ? null : { ...failing, error: result.errorMessage },
      findings: bundleFindings,
      locations:
        unique.length > 0
          ? { status: 'mapped' as const, items: unique }
          : { status: 'unknown' as const },
      evidence: index,
      screenshotEvidenceId: screenshot?.id ?? null,
    });
  }

  private async indexEntry(row: EvidenceRow): Promise<EvidenceIndexEntry> {
    const item = evidenceMapper.fromRow(row);
    const base = { id: item.id, kind: item.kind, ownerKind: item.ownerKind, ownerId: item.ownerId };
    if (isInlineEvidence(item.pathOrJson)) {
      return {
        ...base,
        storage: 'inline',
        name: null,
        bytes: Buffer.byteLength(item.pathOrJson),
        available: true,
      };
    }
    const file = await this.files?.locate(item.runId, item.pathOrJson);
    return {
      ...base,
      storage: 'file',
      name: file?.name ?? evidenceName(item.runId, item.pathOrJson),
      bytes: file?.bytes ?? null,
      available: file != null,
    };
  }

  private async stackLocations(row: EvidenceRow): Promise<BundleLocation[]> {
    if (isInlineEvidence(row.pathOrJson)) {
      return stackRowLocations(parseJson(row.pathOrJson), row.id);
    }
    const file = await this.files?.locate(row.runId, row.pathOrJson);
    if (file == null || file.bytes > STACK_READ_BYTES) return [];
    const bytes = await this.files?.read(file, STACK_READ_BYTES);
    return bytes == null ? [] : stackRowLocations(parseJson(bytes.toString('utf8')), row.id);
  }

  /**
   * The content of one evidence item of a run: redacted text cut at
   * {@link EVIDENCE_TEXT_MAX_CHARS}, or a screenshot up to {@link EVIDENCE_IMAGE_MAX_BYTES} as
   * base64. The id selects a row of that run; its file must lie inside the run folder.
   */
  async readEvidence(runId: string, evidenceId: string): Promise<EvidenceReadResult> {
    if (!SAFE_ID.test(runId) || !SAFE_ID.test(evidenceId)) {
      return notFound('No such evidence in this run');
    }
    const row = this.db
      .select()
      .from(evidence)
      .where(and(eq(evidence.runId, runId), eq(evidence.id, evidenceId)))
      .get();
    if (row === undefined) return notFound('No such evidence in this run');
    const item = evidenceMapper.fromRow(row);
    const base = { ok: true as const, evidenceId: item.id, kind: item.kind };

    if (isInlineEvidence(item.pathOrJson)) {
      if (IMAGE_KINDS.has(item.kind)) {
        return { ok: false, code: 'unsupported', message: 'The evidence is not an image file' };
      }
      return { ...base, content: this.text(item.pathOrJson, Buffer.byteLength(item.pathOrJson)) };
    }
    if (this.files === undefined) {
      return { ok: false, code: 'unavailable', message: 'Evidence files are not available' };
    }
    const file = await this.files.locate(runId, item.pathOrJson);
    if (file === null) {
      return {
        ok: false,
        code: 'unavailable',
        message: 'The evidence file is missing or outside its run folder',
      };
    }
    if (IMAGE_KINDS.has(item.kind)) {
      if (file.bytes > EVIDENCE_IMAGE_MAX_BYTES) {
        return { ok: false, code: 'too_large', message: 'The image is larger than 2 MiB' };
      }
      const bytes = await this.files.read(file, EVIDENCE_IMAGE_MAX_BYTES);
      if (bytes === null) {
        return { ok: false, code: 'unavailable', message: 'The evidence file changed' };
      }
      const mimeType = imageType(bytes);
      if (mimeType === null) {
        return { ok: false, code: 'unsupported', message: 'The evidence is not a JPEG or PNG' };
      }
      return {
        ...base,
        content: { type: 'image', mimeType, base64: bytes.toString('base64'), bytes: bytes.length },
      };
    }
    const bytes = await this.files.read(file, EVIDENCE_TEXT_READ_BYTES);
    if (bytes === null) {
      return { ok: false, code: 'unavailable', message: 'The evidence file changed' };
    }
    const content = this.text(bytes.toString('utf8'), file.bytes);
    return {
      ...base,
      content: bytes.length < file.bytes ? { ...content, truncated: true } : content,
    };
  }

  /** Redacts the whole text first, then cuts it (SPEC §11.1). */
  private text(raw: string, bytes: number) {
    const redacted = this.redactor().redact(raw);
    const truncated = redacted.length > EVIDENCE_TEXT_MAX_CHARS;
    return {
      type: 'text' as const,
      text: truncated ? redacted.slice(0, EVIDENCE_TEXT_MAX_CHARS) : redacted,
      truncated,
      bytes,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Heals

  private pendingOf(json: string | null): PendingHeal | null {
    if (json === null) return null;
    const parsed = PendingHealSchema.safeParse(parseJson(json));
    return parsed.success ? parsed.data : null;
  }

  /** Heals of a project waiting for approval, by slug. */
  listHeals(projectId: string): { heals: PendingHealInfo[] } {
    const rows = this.db
      .select()
      .from(testSpecs)
      .where(and(eq(testSpecs.projectId, projectId), isNotNull(testSpecs.pendingHealJson)))
      .orderBy(asc(testSpecs.slug))
      .all();
    const heals: PendingHealInfo[] = [];
    for (const spec of rows) {
      const pending = this.pendingOf(spec.pendingHealJson);
      if (pending === null) continue;
      const revisionIds = [pending.baseRevisionId, spec.currentRevisionId].filter(
        (id): id is string => id !== null,
      );
      const revisions = new Map(
        this.db
          .select()
          .from(specRevisions)
          .where(inArray(specRevisions.id, revisionIds))
          .all()
          .map((revision) => [revision.id, specRevisionMapper.fromRow(revision)] as const),
      );
      const current =
        spec.currentRevisionId === null ? undefined : revisions.get(spec.currentRevisionId);
      heals.push({
        healId: `${spec.id}:${pending.resultId}`,
        specId: spec.id,
        slug: spec.slug,
        title: (current === undefined ? null : parseSpec(current.spec)?.title) ?? spec.slug,
        baseRevisionId: pending.baseRevisionId,
        baseRevision: revisions.get(pending.baseRevisionId)?.revision ?? null,
        currentRevisionId: spec.currentRevisionId,
        stale: spec.currentRevisionId !== pending.baseRevisionId,
        runId: pending.runId,
        resultId: pending.resultId,
        createdAt: pending.createdAt,
        steps: pending.steps.map((step) => ({
          stepIndex: step.stepIndex,
          oldLocator: step.oldLocator as JsonValue,
          newLocator: step.newLocator as JsonValue,
          matched: step.matched,
        })),
      });
    }
    return this.redact({ heals });
  }

  /**
   * Runs a heal decision on the heal a heal id names. The id's result is checked against the
   * stored pending heal inside the decision's own transaction (SpecStore), so a heal replaced by
   * another connection after it was listed is never decided in its place.
   */
  private decideHeal(
    healId: string,
    decide: (specId: string, expected: ExpectedHeal) => HealDecisionResult,
  ): HealDecisionResult {
    const parts = parseHealId(healId);
    if (parts === null) return { ok: false, code: 'not_found', message: 'Unknown heal' };
    try {
      return decide(parts.specId, { resultId: parts.resultId });
    } catch (error) {
      if (error instanceof HealNotPendingError) {
        return { ok: false, code: 'not_found', message: 'No pending heal' };
      }
      if (error instanceof StaleHealError) {
        return {
          ok: false,
          code: 'stale_heal',
          message:
            error.reason === 'replaced'
              ? 'A newer heal replaced this one; review it again'
              : 'The spec changed since this heal was made; it can only be rejected',
        };
      }
      throw error;
    }
  }

  /** Approves a heal: a new immutable revision (SPEC §9.2). */
  approveHeal(healId: string): HealDecisionResult {
    return this.decideHeal(healId, (specId, expected) => {
      const revision = this.specs.approveHeal(specId, null, expected);
      return { ok: true, specId, revisionId: revision.id, revision: revision.revision };
    });
  }

  /** Rejects a heal; the spec keeps its revision. */
  rejectHeal(healId: string): HealDecisionResult {
    return this.decideHeal(healId, (specId, expected) => {
      this.specs.rejectHeal(specId, expected);
      return { ok: true, specId, revisionId: null, revision: null };
    });
  }
}
