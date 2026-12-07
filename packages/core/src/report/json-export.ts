// JSON export of one run (SPEC §6, §11.1): the run, its pages, the spec revisions it executed,
// its results, findings and evidence index, read through the row mappers. Every string passes the
// redactor again (the second pass for exported reports), and the document carries no local path:
// the project folder is dropped and evidence files are named relative to the run folder.

import { asc, eq, inArray, sql } from 'drizzle-orm';
import {
  RunExportSchema,
  RunTargetSchema,
  type JsonValue,
  type RunExport,
  type RunTargetInfo,
} from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import {
  evidenceMapper,
  findingMapper,
  pageMapper,
  runMapper,
  specRevisionMapper,
  testResultMapper,
  testSpecMapper,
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
import type { Redactor } from '../security/redactor.js';
import { evidenceName, isInlineEvidence } from './evidence-names.js';
import { redactValue } from './redact.js';

export interface RunExportOptions {
  readonly redactor: Redactor;
  readonly engineVersion: string;
  /** Export time; default `Date.now()`. */
  readonly now?: number;
}

/** The target of a run without its local folder: an attach run keeps its URL. */
export function targetInfo(target: unknown): RunTargetInfo {
  const parsed = RunTargetSchema.safeParse(target);
  if (!parsed.success) return { kind: 'managed', url: null };
  return parsed.data.kind === 'attach'
    ? { kind: 'attach', url: parsed.data.url }
    : { kind: 'managed', url: null };
}

/** Builds the export document of `runId`, or `null` for an unknown run. */
export function exportRun(
  service: DatabaseService,
  runId: string,
  options: RunExportOptions,
): RunExport | null {
  const db = service.db;
  const runRow = db.select().from(runs).where(eq(runs.id, runId)).get();
  if (runRow === undefined) return null;
  const run = runMapper.fromRow(runRow);
  const project =
    run.projectId === null
      ? undefined
      : db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(eq(projects.id, run.projectId))
          .get();

  const pageList = db
    .select()
    .from(pages)
    .where(eq(pages.runId, runId))
    .orderBy(asc(sql`rowid`))
    .all()
    .map((row) => pageMapper.fromRow(row));
  const results = db
    .select()
    .from(testResults)
    .where(eq(testResults.runId, runId))
    .orderBy(asc(sql`rowid`))
    .all()
    .map((row) => testResultMapper.fromRow(row));
  const revisionIds = [...new Set(results.map((result) => result.specRevisionId))];
  const revisions =
    revisionIds.length === 0
      ? []
      : db
          .select()
          .from(specRevisions)
          .where(inArray(specRevisions.id, revisionIds))
          .orderBy(asc(specRevisions.revision))
          .all()
          .map((row) => specRevisionMapper.fromRow(row));
  const specIds = [...new Set(revisions.map((revision) => revision.specId))];
  const specs =
    specIds.length === 0
      ? []
      : db
          .select()
          .from(testSpecs)
          .where(inArray(testSpecs.id, specIds))
          .orderBy(asc(testSpecs.slug))
          .all()
          .map((row) => testSpecMapper.fromRow(row));
  const specOfRevision = new Map(revisions.map((revision) => [revision.id, revision.specId]));
  const findingList = db
    .select()
    .from(findings)
    .where(eq(findings.runId, runId))
    .orderBy(asc(sql`rowid`))
    .all()
    .map((row) => findingMapper.fromRow(row));
  const evidenceList = db
    .select()
    .from(evidence)
    .where(eq(evidence.runId, runId))
    .orderBy(asc(sql`rowid`))
    .all()
    .map((row) => evidenceMapper.fromRow(row));

  const document: RunExport = {
    format: 'verdict.run',
    version: 1,
    exportedAt: options.now ?? Date.now(),
    engineVersion: options.engineVersion,
    run: {
      id: run.id,
      project: project ?? null,
      target: targetInfo(run.target),
      origins: run.origins,
      mode: run.mode,
      status: run.status,
      phase: run.phase,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      partial: run.partial,
      score: run.score,
      metrics: run.metrics,
      // Absent (not null) when the run stored no scanner summary.
      ...(run.scanner === undefined || run.scanner === null ? {} : { scanner: run.scanner }),
    },
    pages: pageList.map((page) => ({
      id: page.id,
      url: page.url,
      documentStatus: page.documentStatus,
      pageErrors: page.pageErrors,
      consoleErrors: page.consoleErrors,
      httpErrorResponses: page.httpErrorResponses,
      transportFailures: page.transportFailures,
      axeStatus: page.axeStatus,
      axeViolations: page.axeViolations,
      lcpMs: page.lcpMs,
      cls: page.cls,
      ttfbMs: page.ttfbMs,
      screenshot: page.screenshotPath === null ? null : evidenceName(runId, page.screenshotPath),
    })),
    specs: specs.map((spec) => ({
      id: spec.id,
      slug: spec.slug,
      origin: spec.origin,
      status: spec.status,
      revisions: revisions
        .filter((revision) => revision.specId === spec.id)
        .map((revision) => ({
          id: revision.id,
          revision: revision.revision,
          reason: revision.reason,
          createdAt: revision.createdAt,
          spec: revision.spec,
        })),
    })),
    results: results.map((result) => ({
      id: result.id,
      specId: specOfRevision.get(result.specRevisionId) ?? '',
      specRevisionId: result.specRevisionId,
      status: result.status,
      attempts: result.attempts,
      durationMs: result.durationMs,
      failedStepIndex: result.failedStepIndex,
      errorMessage: result.errorMessage,
      actionHistory: result.actionHistory,
      healed: result.healed,
      heal: result.heal,
    })),
    findings: findingList.map((finding) => ({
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
      patchDiff: finding.patchDiff,
      patchStatus: finding.patchStatus,
      files: finding.files,
      critic: finding.critic,
      groupKey: finding.groupKey,
      ruleId: finding.ruleId,
      target: finding.target,
      ...(finding.verification === undefined || finding.verification === null
        ? {}
        : { verification: finding.verification }),
    })),
    evidence: evidenceList.map((item) => {
      const inline = isInlineEvidence(item.pathOrJson);
      return {
        id: item.id,
        ownerKind: item.ownerKind,
        ownerId: item.ownerId,
        kind: item.kind,
        name: inline ? null : evidenceName(runId, item.pathOrJson),
        inline: inline ? (JSON.parse(item.pathOrJson) as JsonValue) : null,
      };
    }),
  };
  return RunExportSchema.parse(redactValue(document, options.redactor));
}
