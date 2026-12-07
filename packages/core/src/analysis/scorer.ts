import type {
  AxeImpact,
  AxeStatus,
  FindingCategory,
  FindingSource,
  Severity,
  TestPriority,
  TestResultStatus,
} from '@verdict/shared';

export interface ScoreTestResult {
  readonly priority: TestPriority;
  readonly status: TestResultStatus;
}

export interface ScoreAxeViolation {
  readonly ruleId: string;
  readonly impact: AxeImpact;
}

export interface ScorePage {
  /** Stable page identity, used to deduplicate (ruleId, page) axe violations. */
  readonly id: string;
  readonly pageError: boolean;
  readonly axeStatus: AxeStatus;
  readonly axeViolations: readonly ScoreAxeViolation[];
}

export type SecurityVerification =
  'deterministic' | { readonly kind: 'llm'; readonly confidence: number } | 'unverified';

export interface ScoreSecurityFinding {
  readonly source: FindingSource;
  readonly category: FindingCategory;
  readonly severity: Severity;
  readonly ruleId: string;
  readonly target: string;
  readonly verification: SecurityVerification;
}

export interface ScoreSecurityInput {
  /** False means the scanner did not run or did not finish. */
  readonly completed: boolean;
  readonly findings: readonly ScoreSecurityFinding[];
}

export interface ScoreInput {
  readonly tests: readonly ScoreTestResult[];
  readonly pages: readonly ScorePage[];
  /** Omit when Phase 5 scanning was not part of the run. */
  readonly security?: ScoreSecurityInput | undefined;
}

export interface HealthScore {
  readonly overall: number | null;
  readonly functional: number | null;
  readonly stability: number | null;
  readonly a11y: number | null;
  readonly security: number | null;
  readonly notes: string[];
}

const PRIORITY_WEIGHT: Readonly<Record<TestPriority, number>> = {
  p0: 1,
  p1: 0.6,
  p2: 0.3,
};

const SECURITY_PENALTY: Readonly<Record<Severity, number>> = {
  critical: 0.4,
  high: 0.2,
  medium: 0.05,
  low: 0.01,
};

function uniqueAxeCounts(pages: readonly ScorePage[]): { critical: number; serious: number } {
  const seen = new Set<string>();
  let critical = 0;
  let serious = 0;

  for (const page of pages) {
    if (page.axeStatus !== 'ok') continue;
    for (const violation of page.axeViolations) {
      const key = JSON.stringify([violation.ruleId, page.id]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (violation.impact === 'critical') critical += 1;
      if (violation.impact === 'serious') serious += 1;
    }
  }

  return { critical, serious };
}

function securityFindingSurvived(finding: ScoreSecurityFinding): boolean {
  if (finding.category !== 'security') return false;
  if (finding.source !== 'scanner' && finding.source !== 'probe') return false;
  if (finding.verification === 'deterministic') return true;
  return typeof finding.verification === 'object' && finding.verification.confidence >= 0.8;
}

function roundScore(score: number | null): number | null {
  return score === null ? null : Math.round(score * 10_000) / 10_000;
}

function computeSecurityScore(input: ScoreSecurityInput | undefined): number | null {
  if (!input?.completed) return null;

  const seen = new Set<string>();
  let penalty = 0;
  for (const finding of input.findings) {
    if (!securityFindingSurvived(finding)) continue;
    const key = JSON.stringify([finding.ruleId, finding.target]);
    if (seen.has(key)) continue;
    seen.add(key);
    penalty += SECURITY_PENALTY[finding.severity];
  }

  return 1 - Math.min(1, penalty);
}

export function computeHealthScore(input: ScoreInput): HealthScore {
  const notes: string[] = [];
  const executed = input.tests.filter(({ status }) => status !== 'skipped');
  let functional: number | null = null;

  if (executed.length < 3) {
    notes.push('Functional score is n/a because fewer than three tests were executed.');
  } else {
    let possible = 0;
    let earned = 0;
    let failedP0 = false;
    for (const test of executed) {
      const weight = PRIORITY_WEIGHT[test.priority];
      possible += weight;
      if (test.status === 'passed' || test.status === 'flaky') earned += weight;
      if (test.priority === 'p0' && (test.status === 'failed' || test.status === 'timeout')) {
        failedP0 = true;
      }
    }
    functional = earned / possible;
    if (failedP0) {
      functional = Math.min(functional, 0.5);
      notes.push('Functional score is capped at 0.5 because a p0 test failed or timed out.');
    }
  }

  const pageErrors = input.pages.filter(({ pageError }) => pageError).length;
  const timedOutTests = executed.filter(({ status }) => status === 'timeout').length;
  const flakyTests = executed.filter(({ status }) => status === 'flaky').length;
  const stabilityDenominator = input.pages.length + executed.length;
  const stability =
    stabilityDenominator === 0
      ? null
      : 1 - (pageErrors + timedOutTests + flakyTests) / stabilityDenominator;
  if (stability === null)
    notes.push('Stability score is n/a because no pages were crawled and no tests were executed.');

  const successfulAxeScans = input.pages.some(({ axeStatus }) => axeStatus === 'ok');
  let a11y: number | null = null;
  if (successfulAxeScans) {
    const counts = uniqueAxeCounts(input.pages);
    a11y = 1 - Math.min(1, 0.15 * counts.critical + 0.05 * counts.serious);
  } else {
    notes.push('Accessibility score is n/a because no axe scan succeeded.');
  }

  const security = computeSecurityScore(input.security);
  if (security === null && input.security !== undefined)
    notes.push('Security score is n/a because the security scanner did not complete.');

  // §7 explicitly makes functional n/a sufficient to make the overall score n/a.
  if (functional === null) {
    notes.push('Overall score is n/a because the functional score is n/a.');
    // Four decimal places make serialized and JSON-reloaded scores identical.
    return {
      overall: null,
      functional: roundScore(functional),
      stability: roundScore(stability),
      a11y: roundScore(a11y),
      security: roundScore(security),
      notes,
    };
  }

  const weightedScores: { score: number | null; weight: number }[] =
    input.security === undefined
      ? [
          { score: functional, weight: 0.5 },
          { score: stability, weight: 0.3 },
          { score: a11y, weight: 0.2 },
        ]
      : [
          { score: functional, weight: 0.4 },
          { score: stability, weight: 0.25 },
          { score: a11y, weight: 0.15 },
          { score: security, weight: 0.2 },
        ];
  const available = weightedScores.filter(
    (entry): entry is { score: number; weight: number } => entry.score !== null,
  );
  const availableWeight = available.reduce((sum, entry) => sum + entry.weight, 0);
  const overall =
    available.reduce((sum, entry) => sum + entry.score * entry.weight, 0) / availableWeight;

  return {
    overall: roundScore(overall),
    functional: roundScore(functional),
    stability: roundScore(stability),
    a11y: roundScore(a11y),
    security: roundScore(security),
    notes,
  };
}
