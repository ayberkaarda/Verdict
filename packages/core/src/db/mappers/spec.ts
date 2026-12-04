import {
  LocatorFingerprintSchema,
  SpecRevisionSchema,
  SpecStatusChangeSchema,
  TestResultSchema,
  TestSpecRecordSchema,
} from '@verdict/shared';
import type {
  locatorFingerprints,
  specRevisions,
  specStatusChanges,
  testResults,
  testSpecs,
} from '../schema.js';
import { defineMapper, fromJson, fromNullableJson, toJson, toNullableJson } from './mapper.js';

export type TestSpecRow = typeof testSpecs.$inferSelect;
export type SpecRevisionRow = typeof specRevisions.$inferSelect;
export type LocatorFingerprintRow = typeof locatorFingerprints.$inferSelect;
export type TestResultRow = typeof testResults.$inferSelect;
export type SpecStatusChangeRow = typeof specStatusChanges.$inferSelect;

export const testSpecMapper = defineMapper(TestSpecRecordSchema, {
  toRow: (s): TestSpecRow => ({
    id: s.id,
    projectId: s.projectId,
    slug: s.slug,
    origin: s.origin,
    status: s.status,
    currentRevisionId: s.currentRevisionId,
    createdRunId: s.createdRunId,
    healedCount: s.healedCount,
    pendingHealJson: toNullableJson(s.pendingHeal),
  }),
  fromRow: (r: TestSpecRow) => ({
    id: r.id,
    projectId: r.projectId,
    slug: r.slug,
    origin: r.origin,
    status: r.status,
    currentRevisionId: r.currentRevisionId,
    createdRunId: r.createdRunId,
    healedCount: r.healedCount,
    pendingHeal: fromNullableJson(r.pendingHealJson),
  }),
});

export const specRevisionMapper = defineMapper(SpecRevisionSchema, {
  toRow: (s): SpecRevisionRow => ({
    id: s.id,
    specId: s.specId,
    revision: s.revision,
    specJson: toJson(s.spec),
    reason: s.reason,
    createdRunId: s.createdRunId,
    createdAt: s.createdAt,
  }),
  fromRow: (r: SpecRevisionRow) => ({
    id: r.id,
    specId: r.specId,
    revision: r.revision,
    spec: fromJson(r.specJson),
    reason: r.reason,
    createdRunId: r.createdRunId,
    createdAt: r.createdAt,
  }),
});

export const locatorFingerprintMapper = defineMapper(LocatorFingerprintSchema, {
  toRow: (f): LocatorFingerprintRow => ({
    id: f.id,
    specRevisionId: f.specRevisionId,
    resultId: f.resultId,
    stepIndex: f.stepIndex,
    fingerprintJson: toJson(f.fingerprint),
    createdAt: f.createdAt,
  }),
  fromRow: (r: LocatorFingerprintRow) => ({
    id: r.id,
    specRevisionId: r.specRevisionId,
    resultId: r.resultId,
    stepIndex: r.stepIndex,
    fingerprint: fromJson(r.fingerprintJson),
    createdAt: r.createdAt,
  }),
});

export const testResultMapper = defineMapper(TestResultSchema, {
  toRow: (t): TestResultRow => ({
    id: t.id,
    runId: t.runId,
    specRevisionId: t.specRevisionId,
    status: t.status,
    attempts: t.attempts,
    durationMs: t.durationMs,
    failedStepIndex: t.failedStepIndex,
    errorMessage: t.errorMessage,
    actionHistoryJson: toJson(t.actionHistory),
    healed: t.healed,
    healJson: toNullableJson(t.heal),
  }),
  fromRow: (r: TestResultRow) => ({
    id: r.id,
    runId: r.runId,
    specRevisionId: r.specRevisionId,
    status: r.status,
    attempts: r.attempts,
    durationMs: r.durationMs,
    failedStepIndex: r.failedStepIndex,
    errorMessage: r.errorMessage,
    actionHistory: fromJson(r.actionHistoryJson),
    healed: r.healed,
    heal: fromNullableJson(r.healJson),
  }),
});

export const specStatusChangeMapper = defineMapper(SpecStatusChangeSchema, {
  toRow: (c): SpecStatusChangeRow => ({ ...c }),
  fromRow: (r: SpecStatusChangeRow) => ({ ...r }),
});
