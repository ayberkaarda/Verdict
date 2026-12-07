import { describe, expect, it } from 'vitest';
import { HealthScoreSchema, RunScoreSchema } from '@verdict/shared';
import {
  computeHealthScore,
  type ScoreInput,
  type ScoreTestResult,
} from '../../src/analysis/index.js';

const passes = (count: number): ScoreTestResult[] =>
  Array.from({ length: count }, (): ScoreTestResult => ({ priority: 'p1', status: 'passed' }));

const okPage = { id: 'page-1', pageError: false, axeStatus: 'ok' as const, axeViolations: [] };

describe('score breakdown', () => {
  it('reports the three base weights without scanning and no security part', () => {
    const score = computeHealthScore({ tests: passes(3), pages: [okPage] });
    expect(score.breakdown).toEqual({
      baseWeights: { functional: 0.5, stability: 0.3, a11y: 0.2, security: null },
      weights: { functional: 0.5, stability: 0.3, a11y: 0.2, security: null },
    });
  });

  it('renormalises over the sub-scores that are available', () => {
    const score = computeHealthScore({
      tests: passes(3),
      pages: [],
      security: { completed: false, findings: [] },
    });
    // Functional and stability only: 0.40 / 0.65 and 0.25 / 0.65.
    expect(score.a11y).toBeNull();
    expect(score.security).toBeNull();
    expect(score.breakdown?.baseWeights).toEqual({
      functional: 0.4,
      stability: 0.25,
      a11y: 0.15,
      security: 0.2,
    });
    expect(score.breakdown?.weights).toEqual({
      functional: 0.6154,
      stability: 0.3846,
      a11y: null,
      security: null,
    });
    expect(score.breakdown?.security).toEqual({
      completed: false,
      penalty: 0,
      counted: [],
      partial: false,
      unverifiedHigh: 0,
    });
  });

  it('reports no weights in use when the overall score is n/a', () => {
    const score = computeHealthScore({ tests: [], pages: [okPage] });
    expect(score.overall).toBeNull();
    expect(score.breakdown?.weights).toEqual({
      functional: null,
      stability: null,
      a11y: null,
      security: null,
    });
  });

  it('lists the counted security findings after filtering and deduplication', () => {
    const input: ScoreInput = {
      tests: passes(3),
      pages: [okPage],
      security: {
        completed: true,
        findings: [
          {
            source: 'scanner',
            category: 'security',
            severity: 'critical',
            ruleId: 'secrets.key',
            target: 'src/a.ts',
            verification: 'deterministic',
          },
          {
            source: 'scanner',
            category: 'security',
            severity: 'critical',
            ruleId: 'secrets.key',
            target: 'src/a.ts',
            verification: 'deterministic',
          },
          {
            source: 'probe',
            category: 'security',
            severity: 'high',
            ruleId: 'xss.reflected',
            target: 'http://localhost:3000/search',
            verification: { kind: 'llm', confidence: 0.8 },
          },
          {
            source: 'scanner',
            category: 'security',
            severity: 'high',
            ruleId: 'sql.concat',
            target: 'src/db.ts',
            verification: { kind: 'llm', confidence: 0.79 },
          },
          {
            source: 'scanner',
            category: 'security',
            severity: 'medium',
            ruleId: 'eval',
            target: 'src/e.ts',
            verification: 'unverified',
          },
        ],
      },
    };
    const score = computeHealthScore(input);
    expect(score.security).toBeCloseTo(0.4);
    expect(score.breakdown?.security).toEqual({
      completed: true,
      penalty: 0.6,
      counted: [
        { ruleId: 'secrets.key', target: 'src/a.ts', severity: 'critical', penalty: 0.4 },
        {
          ruleId: 'xss.reflected',
          target: 'http://localhost:3000/search',
          severity: 'high',
          penalty: 0.2,
        },
      ],
      partial: false,
      unverifiedHigh: 0,
    });
    expect(score.breakdown?.weights.security).toBe(0.2);
  });

  it('caps the reported penalty at 1', () => {
    const findings = Array.from({ length: 4 }, (_, index) => ({
      source: 'scanner' as const,
      category: 'security' as const,
      severity: 'critical' as const,
      ruleId: `rule-${String(index)}`,
      target: 'src/a.ts',
      verification: 'deterministic' as const,
    }));
    const score = computeHealthScore({
      tests: passes(3),
      pages: [okPage],
      security: { completed: true, findings },
    });
    expect(score.security).toBe(0);
    expect(score.breakdown?.security?.penalty).toBe(1);
    expect(score.breakdown?.security?.counted).toHaveLength(4);
  });

  it('survives both shared schemas and a JSON round trip unchanged', () => {
    const score = computeHealthScore({
      tests: passes(3),
      pages: [okPage],
      security: {
        completed: true,
        findings: [
          {
            source: 'scanner',
            category: 'security',
            severity: 'low',
            ruleId: 'hdr.nosniff',
            target: 'http://localhost:3000/',
            verification: 'deterministic',
          },
        ],
      },
    });
    const reloaded: unknown = JSON.parse(JSON.stringify(score));
    expect(RunScoreSchema.parse(reloaded)).toEqual(score);
    expect(HealthScoreSchema.parse(reloaded)).toEqual(score);
  });

  it('still accepts scores stored without a breakdown', () => {
    const legacy = {
      overall: 0.9,
      functional: 1,
      stability: 1,
      a11y: 0.5,
      security: null,
      notes: [],
    };
    expect(RunScoreSchema.parse(legacy)).toEqual(legacy);
  });

  it('marks the sub-score partial when high or critical findings stayed unverified', () => {
    const finding = (
      ruleId: string,
      severity: 'critical' | 'high' | 'medium',
      verification: 'unverified' | 'rejected',
      target = 'src/a.ts',
    ) => ({
      source: 'scanner' as const,
      category: 'security' as const,
      severity,
      ruleId,
      target,
      verification,
    });
    const score = computeHealthScore({
      tests: passes(3),
      pages: [okPage],
      security: {
        completed: true,
        findings: [
          finding('sql', 'critical', 'unverified'),
          finding('sql', 'critical', 'unverified'),
          finding('xss', 'high', 'unverified', 'src/b.ts'),
          finding('eval', 'medium', 'unverified'),
          finding('exec', 'critical', 'rejected'),
        ],
      },
    });
    // The formula is unchanged: nothing counted, so 1.
    expect(score.security).toBe(1);
    expect(score.breakdown?.security).toMatchObject({ partial: true, unverifiedHigh: 2 });
  });

  it('does not mark a scan partial for rejected or medium unverified findings only', () => {
    const score = computeHealthScore({
      tests: passes(3),
      pages: [okPage],
      security: {
        completed: true,
        findings: [
          {
            source: 'scanner',
            category: 'security',
            severity: 'critical',
            ruleId: 'exec',
            target: 'src/a.ts',
            verification: 'rejected',
          },
          {
            source: 'scanner',
            category: 'security',
            severity: 'medium',
            ruleId: 'eval',
            target: 'src/a.ts',
            verification: 'unverified',
          },
        ],
      },
    });
    expect(score.breakdown?.security).toMatchObject({ partial: false, unverifiedHigh: 0 });
  });
});
