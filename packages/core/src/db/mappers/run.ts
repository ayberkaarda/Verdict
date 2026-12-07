import {
  PageSchema,
  ProjectSchema,
  RunEventRecordSchema,
  RunSchema,
  WorkspaceTrustSchema,
} from '@verdict/shared';
import type { pages, projects, runEvents, runs, workspaceTrust } from '../schema.js';
import { defineMapper, fromJson, fromNullableJson, toJson, toNullableJson } from './mapper.js';

export type ProjectRow = typeof projects.$inferSelect;
export type WorkspaceTrustRow = typeof workspaceTrust.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type RunEventRow = typeof runEvents.$inferSelect;
export type PageRow = typeof pages.$inferSelect;

export const projectMapper = defineMapper(ProjectSchema, {
  toRow: (p): ProjectRow => ({
    id: p.id,
    path: p.path,
    name: p.name,
    fingerprint: p.fingerprint,
    analysisJson: toNullableJson(p.analysis),
    launchPlanJson: toNullableJson(p.launchPlan),
    createdAt: p.createdAt,
    lastRunAt: p.lastRunAt,
  }),
  fromRow: (r: ProjectRow) => ({
    id: r.id,
    path: r.path,
    name: r.name,
    fingerprint: r.fingerprint,
    analysis: fromNullableJson(r.analysisJson),
    launchPlan: fromNullableJson(r.launchPlanJson),
    createdAt: r.createdAt,
    lastRunAt: r.lastRunAt,
  }),
});

export const workspaceTrustMapper = defineMapper(WorkspaceTrustSchema, {
  toRow: (w): WorkspaceTrustRow => ({ ...w }),
  fromRow: (r: WorkspaceTrustRow) => ({ ...r }),
});

export const runMapper = defineMapper(RunSchema, {
  toRow: (run): RunRow => ({
    id: run.id,
    projectId: run.projectId,
    targetJson: toJson(run.target),
    originsJson: toJson(run.origins),
    mode: run.mode,
    status: run.status,
    phase: run.phase,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    partial: run.partial,
    scoreJson: toNullableJson(run.score),
    metricsJson: toNullableJson(run.metrics),
    scannerJson: toNullableJson(run.scanner ?? null),
  }),
  fromRow: (r: RunRow) => ({
    id: r.id,
    projectId: r.projectId,
    target: fromJson(r.targetJson),
    origins: fromJson(r.originsJson),
    mode: r.mode,
    status: r.status,
    phase: r.phase,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    partial: r.partial,
    score: fromNullableJson(r.scoreJson),
    metrics: fromNullableJson(r.metricsJson),
    // SQL NULL reads back as absent: runs without a scanner summary keep their shape.
    scanner: r.scannerJson === null ? undefined : fromJson(r.scannerJson),
  }),
});

export const runEventMapper = defineMapper(RunEventRecordSchema, {
  toRow: (e): RunEventRow => ({
    id: e.id,
    runId: e.runId,
    ts: e.ts,
    type: e.type,
    payloadJson: toJson(e.payload),
  }),
  fromRow: (r: RunEventRow) => ({
    id: r.id,
    runId: r.runId,
    ts: r.ts,
    type: r.type,
    payload: fromJson(r.payloadJson),
  }),
});

export const pageMapper = defineMapper(PageSchema, {
  toRow: (p): PageRow => ({
    id: p.id,
    runId: p.runId,
    url: p.url,
    documentStatus: p.documentStatus,
    pageErrors: p.pageErrors,
    consoleErrors: p.consoleErrors,
    httpErrorResponses: p.httpErrorResponses,
    transportFailures: p.transportFailures,
    axeStatus: p.axeStatus,
    axeViolations: toJson(p.axeViolations),
    lcpMs: p.lcpMs,
    cls: p.cls,
    ttfbMs: p.ttfbMs,
    screenshotPath: p.screenshotPath,
  }),
  fromRow: (r: PageRow) => ({
    ...r,
    axeViolations: fromJson(r.axeViolations),
  }),
});
