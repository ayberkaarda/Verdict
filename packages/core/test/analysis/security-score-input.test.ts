import { describe, expect, it } from 'vitest';
import type { ScannerSummary } from '@verdict/shared';
import {
  computeHealthScore,
  securityScoreInput,
  type SecurityScoreFindingRow,
} from '../../src/analysis/index.js';

const completed = { status: 'completed' } as const;

function row(extra: Partial<SecurityScoreFindingRow> = {}): SecurityScoreFindingRow {
  return {
    source: 'scanner',
    category: 'security',
    severity: 'high',
    confidence: 0.9,
    ruleId: 'rule-a',
    target: 'src/a.ts',
    verification: 'deterministic',
    ...extra,
  };
}

const threePages = [{ id: 'p', pageError: false, axeStatus: 'ok' as const, axeViolations: [] }];
const threeTests = Array.from({ length: 3 }, () => ({
  priority: 'p0' as const,
  status: 'passed' as const,
}));

describe('securityScoreInput', () => {
  it('is undefined for Quick (no summary or quick_mode not_run) so three weights stay', () => {
    expect(securityScoreInput([row()], null)).toBeUndefined();
    const quick: Pick<ScannerSummary, 'status' | 'reason'> = {
      status: 'not_run',
      reason: 'quick_mode',
    };
    expect(securityScoreInput([row()], quick)).toBeUndefined();
    const score = computeHealthScore({
      tests: threeTests,
      pages: threePages,
      security: securityScoreInput([], quick),
    });
    expect(score.overall).toBeCloseTo(1);
    expect(score.notes.join(' ')).not.toContain('Security');
  });

  it('is completed only when the scanner status is completed', () => {
    expect(securityScoreInput([row()], completed)?.completed).toBe(true);
    for (const status of ['incomplete', 'not_run'] as const) {
      const reason = status === 'not_run' ? ({ reason: 'app_not_started' } as const) : {};
      const input = securityScoreInput([row()], { status, ...reason });
      expect(input).toEqual({ completed: false, findings: [] });
    }
  });

  it('gives security n/a and renormalises when the scanner is incomplete or not run', () => {
    const input = securityScoreInput([row()], { status: 'incomplete' });
    const score = computeHealthScore({ tests: threeTests, pages: threePages, security: input });
    expect(score.security).toBeNull();
    expect(score.overall).toBeCloseTo(1);
  });

  it('uses the four-weight formula when completed', () => {
    const input = securityScoreInput(
      [
        row({ severity: 'critical' }),
        row({ ruleId: 'b', severity: 'high' }),
        row({ ruleId: 'c', severity: 'high' }),
      ],
      completed,
    );
    const score = computeHealthScore({ tests: threeTests, pages: threePages, security: input });
    expect(score.security).toBeCloseTo(0.2);
    expect(score.overall).toBeCloseTo(0.4 + 0.25 + 0.15 + 0.2 * 0.2);
  });

  it('keeps only category security findings from scanner and probe sources', () => {
    const input = securityScoreInput(
      [
        row({ category: 'a11y', severity: 'critical', ruleId: 'color-contrast' }),
        row({ source: 'llm', ruleId: 'llm-rule' }),
        row({ source: 'probe', ruleId: 'probe-rule', target: 'http://localhost/x' }),
        row({ ruleId: null }),
      ],
      completed,
    );
    expect(input?.findings.map((f) => f.ruleId)).toEqual(['probe-rule']);
    const score = computeHealthScore({
      tests: [],
      pages: [],
      security: securityScoreInput([row({ category: 'a11y', severity: 'critical' })], completed),
    });
    expect(score.security).toBe(1);
  });

  it('maps verification: deterministic, llm_confirmed with confidence, everything else unverified', () => {
    const input = securityScoreInput(
      [
        row({ ruleId: 'd' }),
        row({ ruleId: 'c', verification: 'llm_confirmed', confidence: 0.85 }),
        row({ ruleId: 'r', verification: 'llm_rejected' }),
        row({ ruleId: 'u', verification: 'unverified' }),
        row({ ruleId: 'n', verification: null }),
        row({ ruleId: 'x', verification: undefined }),
      ],
      completed,
    );
    expect(input?.findings.map((f) => f.verification)).toEqual([
      'deterministic',
      { kind: 'llm', confidence: 0.85 },
      'unverified',
      'unverified',
      'unverified',
      'unverified',
    ]);
  });

  it('excludes unverified, llm_rejected and llm_confirmed below 0.8 from the score', () => {
    const score = (verification: SecurityScoreFindingRow['verification'], confidence: number) =>
      computeHealthScore({
        tests: [],
        pages: [],
        security: securityScoreInput(
          [row({ severity: 'critical', verification, confidence })],
          completed,
        ),
      }).security;
    expect(score('unverified', 0.99)).toBe(1);
    expect(score('llm_rejected', 0.99)).toBe(1);
    expect(score('llm_confirmed', 0.79)).toBe(1);
    expect(score('llm_confirmed', 0.8)).toBeCloseTo(0.6);
    expect(score('deterministic', 0.1)).toBeCloseTo(0.6);
  });

  it('deduplicates by (ruleId, target)', () => {
    const score = computeHealthScore({
      tests: [],
      pages: [],
      security: securityScoreInput(
        [
          row({ severity: 'high' }),
          row({ severity: 'high' }),
          row({ target: 'src/b.ts', severity: 'high' }),
        ],
        completed,
      ),
    });
    expect(score.security).toBeCloseTo(0.6);
  });
});
