import { describe, expect, it } from 'vitest';
import {
  FindingSchema,
  PatchStatusSchema,
  PatchStatusValues,
  RunPhaseSchema,
  RunSchema,
  SpecOriginSchema,
  SpecStatusSchema,
  TestResultStatusSchema,
  type Finding,
} from '@verdict/shared';

const baseFinding: Finding = {
  id: 'f1',
  runId: 'r1',
  resultId: 'res1',
  pageId: null,
  source: 'runner',
  severity: 'low',
  confidence: 1,
  category: 'flaky',
  title: 'Flaky test',
  observations: [],
  hypothesis: '',
  recommendation: '',
  reproductionSteps: [],
  patchDiff: null,
  patchStatus: 'none',
  files: [],
  critic: null,
  groupKey: 'flaky:login',
  ruleId: null,
  target: null,
};

describe('domain enums', () => {
  it('keeps provenance and lifecycle separate', () => {
    expect(SpecOriginSchema.options).toEqual(['smoke', 'openapi', 'llm', 'adaptive']);
    expect(SpecStatusSchema.options).toEqual(['active', 'kept', 'retired']);
    expect(SpecStatusSchema.safeParse('llm').success).toBe(false);
  });

  it('exposes the value tuples the drizzle schema uses', () => {
    expect(PatchStatusSchema.options).toEqual([...PatchStatusValues]);
    expect(TestResultStatusSchema.options).toContain('timeout');
  });

  it('covers every RunOrchestrator state', () => {
    for (const phase of ['starting_app', 'adapting', 'done', 'cancelled', 'failed']) {
      expect(RunPhaseSchema.parse(phase)).toBe(phase);
    }
  });
});

describe('domain entities', () => {
  it('accepts a runner finding owned by a result', () => {
    expect(FindingSchema.parse(baseFinding)).toEqual(baseFinding);
  });

  it('requires rule id and target for scanner and probe findings', () => {
    const scanner = { ...baseFinding, source: 'scanner', resultId: null, category: 'config' };
    expect(FindingSchema.safeParse(scanner).success).toBe(false);
    expect(
      FindingSchema.safeParse({ ...scanner, ruleId: 'hardcoded-secret', target: 'src/app.ts' })
        .success,
    ).toBe(true);
  });

  it('requires a page and no result for visual findings', () => {
    const visual = { ...baseFinding, source: 'visual', category: 'visual' };
    expect(FindingSchema.safeParse(visual).success).toBe(false);
    expect(FindingSchema.safeParse({ ...visual, resultId: null, pageId: 'p1' }).success).toBe(true);
  });

  it('rejects out-of-range confidence and unknown enum values', () => {
    expect(FindingSchema.safeParse({ ...baseFinding, confidence: 1.2 }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...baseFinding, patchStatus: 'maybe' }).success).toBe(false);
  });

  it('uses null, not undefined, for absent values', () => {
    const run = {
      id: 'r1',
      projectId: null,
      target: { kind: 'attach', url: 'http://localhost:3000' },
      origins: ['http://localhost:3000'],
      mode: 'quick',
      status: 'running',
      phase: 'crawling',
      startedAt: 1,
      finishedAt: null,
      partial: false,
      score: null,
      metrics: null,
    };
    expect(RunSchema.parse(run)).toEqual(run);
    const withoutFinishedAt: Record<string, unknown> = { ...run };
    delete withoutFinishedAt['finishedAt'];
    expect(RunSchema.safeParse(withoutFinishedAt).success).toBe(false);
  });
});
