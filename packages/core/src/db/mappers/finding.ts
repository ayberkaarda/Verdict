import { EvidenceSchema, FindingSchema, VisualBaselineSchema } from '@verdict/shared';
import type { evidence, findings, visualBaselines } from '../schema.js';
import { defineMapper, fromJson, toJson } from './mapper.js';

export type EvidenceRow = typeof evidence.$inferSelect;
export type VisualBaselineRow = typeof visualBaselines.$inferSelect;
export type FindingRow = typeof findings.$inferSelect;

export const evidenceMapper = defineMapper(EvidenceSchema, {
  toRow: (e): EvidenceRow => ({ ...e }),
  fromRow: (r: EvidenceRow) => ({ ...r }),
});

export const visualBaselineMapper = defineMapper(VisualBaselineSchema, {
  toRow: (b): VisualBaselineRow => ({
    id: b.id,
    projectId: b.projectId,
    pagePath: b.pagePath,
    viewport: toJson(b.viewport),
    imagePath: b.imagePath,
    approvedRunId: b.approvedRunId,
    createdAt: b.createdAt,
  }),
  fromRow: (r: VisualBaselineRow) => ({
    ...r,
    viewport: fromJson(r.viewport),
  }),
});

export const findingMapper = defineMapper(FindingSchema, {
  toRow: (f): FindingRow => ({
    id: f.id,
    runId: f.runId,
    resultId: f.resultId,
    pageId: f.pageId,
    source: f.source,
    severity: f.severity,
    confidence: f.confidence,
    category: f.category,
    title: f.title,
    observationsJson: toJson(f.observations),
    hypothesis: f.hypothesis,
    recommendation: f.recommendation,
    reproductionStepsJson: toJson(f.reproductionSteps),
    patchDiff: f.patchDiff,
    patchStatus: f.patchStatus,
    filesJson: toJson(f.files),
    criticJson: toJson(f.critic),
    groupKey: f.groupKey,
    ruleId: f.ruleId,
    target: f.target,
    verification: f.verification ?? null,
  }),
  fromRow: (r: FindingRow) => ({
    id: r.id,
    runId: r.runId,
    resultId: r.resultId,
    pageId: r.pageId,
    source: r.source,
    severity: r.severity,
    confidence: r.confidence,
    category: r.category,
    title: r.title,
    observations: fromJson(r.observationsJson),
    hypothesis: r.hypothesis,
    recommendation: r.recommendation,
    reproductionSteps: fromJson(r.reproductionStepsJson),
    patchDiff: r.patchDiff,
    patchStatus: r.patchStatus,
    files: fromJson(r.filesJson),
    critic: fromJson(r.criticJson),
    groupKey: r.groupKey,
    ruleId: r.ruleId,
    target: r.target,
    // SQL NULL reads back as absent, so findings of other sources keep their shape.
    verification: r.verification ?? undefined,
  }),
});
