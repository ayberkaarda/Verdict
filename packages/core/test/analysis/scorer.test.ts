import { describe, expect, it } from 'vitest';
import {
  computeHealthScore,
  type ScoreInput,
  type ScoreTestResult,
} from '../../src/analysis/index.js';

const p2Passes = (): ScoreTestResult[] =>
  Array.from({ length: 4 }, (): ScoreTestResult => ({ priority: 'p2', status: 'passed' }));

describe('computeHealthScore', () => {
  it('returns functional and overall n/a when zero tests were executed', () => {
    const score = computeHealthScore({ tests: [], pages: [] });

    expect(score.functional).toBeNull();
    expect(score.overall).toBeNull();
    expect(score.stability).toBeNull();
  });

  it('caps functional at 0.5 when any failed p0 outweighs passing p2 tests', () => {
    const score = computeHealthScore({
      tests: [...p2Passes(), { priority: 'p0', status: 'failed' }],
      pages: [],
    });

    expect(score.functional).toBeCloseTo(0.5);
  });

  it('does not apply the p0 cap when only lower priority tests fail', () => {
    const score = computeHealthScore({
      tests: [
        { priority: 'p0', status: 'passed' },
        { priority: 'p2', status: 'failed' },
        { priority: 'p2', status: 'failed' },
      ],
      pages: [],
    });

    expect(score.functional).toBeCloseTo(1 / 1.6);
  });

  it('counts flaky as passed for functional and once as a stability penalty, while skipped changes neither', () => {
    const baseline = computeHealthScore({
      tests: [
        { priority: 'p0', status: 'passed' },
        { priority: 'p1', status: 'passed' },
        { priority: 'p2', status: 'passed' },
      ],
      pages: [],
    });
    const withFlakyAndSkipped = computeHealthScore({
      tests: [
        { priority: 'p0', status: 'passed' },
        { priority: 'p1', status: 'flaky' },
        { priority: 'p2', status: 'passed' },
        { priority: 'p0', status: 'skipped' },
      ],
      pages: [],
    });

    if (baseline.functional === null) {
      throw new Error('Expected the baseline functional score to be available');
    }

    expect(withFlakyAndSkipped.functional).toBeCloseTo(baseline.functional);
    expect(withFlakyAndSkipped.stability).toBeCloseTo(2 / 3);
  });

  it('returns a11y n/a when every axe scan failed', () => {
    const score = computeHealthScore({
      tests: [],
      pages: [{ id: 'page-1', pageError: false, axeStatus: 'failed', axeViolations: [] }],
    });

    expect(score.a11y).toBeNull();
  });

  it('drops n/a sub-score weights and renormalises the remainder', () => {
    const score = computeHealthScore({
      tests: [
        { priority: 'p2', status: 'passed' },
        { priority: 'p2', status: 'passed' },
        { priority: 'p2', status: 'passed' },
        { priority: 'p2', status: 'passed' },
        { priority: 'p2', status: 'failed' },
      ],
      pages: Array.from({ length: 5 }, (_, index) => ({
        id: `page-${String(index + 1)}`,
        pageError: index < 4,
        axeStatus: 'failed' as const,
        axeViolations: [],
      })),
    });

    expect(score.functional).toBeCloseTo(0.8);
    expect(score.stability).toBeCloseTo(0.6);
    expect(score.a11y).toBeNull();
    expect(score.overall).toBeCloseTo((0.5 * 0.8 + 0.3 * 0.6) / 0.8);
  });

  it('uses the Phase 5 four-weight formula and renormalises when security is n/a', () => {
    const score = computeHealthScore({
      tests: [
        { priority: 'p2', status: 'passed' },
        { priority: 'p2', status: 'passed' },
        { priority: 'p2', status: 'passed' },
        { priority: 'p2', status: 'passed' },
        { priority: 'p2', status: 'failed' },
      ],
      pages: Array.from({ length: 5 }, (_, index) => ({
        id: `page-${String(index + 1)}`,
        pageError: index < 4,
        axeStatus: 'ok' as const,
        axeViolations: [],
      })),
      security: { completed: false, findings: [] },
    });

    expect(score.security).toBeNull();
    expect(score.overall).toBeCloseTo((0.4 * 0.8 + 0.25 * 0.6 + 0.15 * 1) / 0.8);
  });

  it('scores unique verified Phase 5 findings and preserves the score through JSON reload', () => {
    const input: ScoreInput = {
      tests: [
        { priority: 'p0', status: 'passed' },
        { priority: 'p0', status: 'passed' },
        { priority: 'p0', status: 'passed' },
      ],
      pages: [{ id: 'page-1', pageError: false, axeStatus: 'ok', axeViolations: [] }],
      security: {
        completed: true,
        findings: [
          {
            source: 'scanner',
            category: 'security',
            severity: 'critical',
            ruleId: 'rule-critical',
            target: 'src/a.ts',
            verification: 'deterministic',
          },
          {
            source: 'probe',
            category: 'security',
            severity: 'high',
            ruleId: 'rule-high-a',
            target: 'https://localhost/a',
            verification: 'deterministic',
          },
          {
            source: 'probe',
            category: 'security',
            severity: 'high',
            ruleId: 'rule-high-b',
            target: 'https://localhost/b',
            verification: { kind: 'llm', confidence: 0.8 },
          },
          {
            source: 'scanner',
            category: 'security',
            severity: 'critical',
            ruleId: 'rule-critical',
            target: 'src/a.ts',
            verification: 'deterministic',
          },
          {
            source: 'scanner',
            category: 'security',
            severity: 'critical',
            ruleId: 'unverified',
            target: 'src/b.ts',
            verification: { kind: 'llm', confidence: 0.79 },
          },
        ],
      },
    };
    const original = computeHealthScore(input);
    const reloadedInput = JSON.parse(JSON.stringify(input)) as ScoreInput;
    const reloaded = computeHealthScore(reloadedInput);

    expect(original.security).toBeCloseTo(0.2);
    expect(original.overall).toBeCloseTo(0.84);
    expect(reloaded).toEqual(original);
  });

  it('counts only category security findings, so scanner-sourced a11y findings do not move the score', () => {
    const score = computeHealthScore({
      tests: [],
      pages: [],
      security: {
        completed: true,
        findings: [
          {
            source: 'scanner',
            category: 'a11y',
            severity: 'critical',
            ruleId: 'color-contrast',
            target: 'http://localhost/',
            verification: 'deterministic',
          },
        ],
      },
    });

    expect(score.security).toBe(1);
  });

  it('deduplicates axe violations by rule and page and ignores scans that failed', () => {
    const score = computeHealthScore({
      tests: [],
      pages: [
        {
          id: 'page-1',
          pageError: false,
          axeStatus: 'ok',
          axeViolations: [
            { ruleId: 'critical-rule', impact: 'critical' },
            { ruleId: 'critical-rule', impact: 'critical' },
            { ruleId: 'serious-rule', impact: 'serious' },
          ],
        },
        {
          id: 'page-2',
          pageError: false,
          axeStatus: 'failed',
          axeViolations: [{ ruleId: 'critical-rule', impact: 'critical' }],
        },
      ],
    });

    expect(score.a11y).toBeCloseTo(0.8);
  });
});
