import type {
  HealthScore as SharedHealthScore,
  AxeImpact,
  AxeStatus,
  ScannerStatus,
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

/**
 * `unverified`: no model call settled it (no model, no calls left, no time); `rejected`: the
 * verifier rejected it. Neither is counted; unverified high and critical findings mark the
 * sub-score partial.
 */
export type SecurityVerification =
  | 'deterministic'
  | { readonly kind: 'llm'; readonly confidence: number }
  | 'unverified'
  | 'rejected';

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
  /**
   * The PROBING status when probes were part of the run. `incomplete` marks the sub-score
   * partial; `not_run` and `completed` change nothing. Absent for runs without probes.
   */
  readonly probes?: { readonly status: ScannerStatus } | undefined;
}

export interface ScoreInput {
  readonly tests: readonly ScoreTestResult[];
  readonly pages: readonly ScorePage[];
  /** Omit when Phase 5 scanning was not part of the run. */
  readonly security?: ScoreSecurityInput | undefined;
}

/** Weight per sub-score; `null` where the sub-score took no part in the overall score. */
export interface ScoreWeights {
  readonly functional: number | null;
  readonly stability: number | null;
  readonly a11y: number | null;
  readonly security: number | null;
}

/** One security finding the scorer charged: once per (ruleId, target), after filtering. */
export interface CountedSecurityFinding {
  readonly ruleId: string;
  readonly target: string;
  readonly severity: Severity;
  readonly penalty: number;
}

export interface SecurityBreakdown {
  /** The scanner finished; otherwise nothing is counted and the sub-score is n/a. */
  readonly completed: boolean;
  /** The penalty applied, capped at 1: the security sub-score is `1 - penalty` when completed. */
  readonly penalty: number;
  readonly counted: CountedSecurityFinding[];
  /** High or critical findings stayed unverified: the sub-score may be better than the truth. */
  readonly partial: boolean;
  /** Unique (ruleId, target) pairs of unverified high or critical security findings. */
  readonly unverifiedHigh: number;
  /**
   * Probes started but did not finish: the sub-score may miss findings, so it is partial. Present
   * only when probes were part of the run; probes that did not run never set it.
   */
  readonly probesIncomplete?: boolean | undefined;
}

/** How the scorer arrived at its numbers, so front ends display rather than recompute them. */
export interface ScoreBreakdown {
  /** The formula's weights before renormalisation (three weights without scanning, else four). */
  readonly baseWeights: ScoreWeights;
  /** The weights actually used: renormalised over the available sub-scores; all `null` when n/a. */
  readonly weights: ScoreWeights;
  /** Present when scanning was part of the run. */
  readonly security?: SecurityBreakdown | undefined;
}

export interface HealthScore {
  readonly overall: number | null;
  readonly functional: number | null;
  readonly stability: number | null;
  readonly a11y: number | null;
  readonly security: number | null;
  readonly notes: string[];
  /** Absent on scores stored before the scorer reported its breakdown. */
  readonly breakdown?: ScoreBreakdown | undefined;
}

// The shared schemas (events and contract) describe exactly what this scorer returns.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type ScorerMatchesSharedSchema = Assert<Same<HealthScore, SharedHealthScore>>;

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

function computeSecurityScore(input: ScoreSecurityInput): {
  score: number | null;
  breakdown: SecurityBreakdown;
} {
  if (!input.completed) {
    return {
      score: null,
      breakdown: { completed: false, penalty: 0, counted: [], partial: false, unverifiedHigh: 0 },
    };
  }

  const seen = new Set<string>();
  const unverified = new Set<string>();
  const counted: CountedSecurityFinding[] = [];
  let penalty = 0;
  for (const finding of input.findings) {
    if (
      finding.verification === 'unverified' &&
      finding.category === 'security' &&
      (finding.source === 'scanner' || finding.source === 'probe') &&
      (finding.severity === 'critical' || finding.severity === 'high')
    ) {
      unverified.add(JSON.stringify([finding.ruleId, finding.target]));
    }
    if (!securityFindingSurvived(finding)) continue;
    const key = JSON.stringify([finding.ruleId, finding.target]);
    if (seen.has(key)) continue;
    seen.add(key);
    const charge = SECURITY_PENALTY[finding.severity];
    counted.push({
      ruleId: finding.ruleId,
      target: finding.target,
      severity: finding.severity,
      penalty: charge,
    });
    penalty += charge;
  }

  const probesIncomplete = input.probes?.status === 'incomplete';
  const applied = Math.min(1, penalty);
  return {
    score: 1 - applied,
    breakdown: {
      completed: true,
      penalty: roundScore(applied) ?? 0,
      counted,
      partial: unverified.size > 0 || probesIncomplete,
      unverifiedHigh: unverified.size,
      ...(input.probes === undefined ? {} : { probesIncomplete }),
    },
  };
}

const NO_WEIGHTS: ScoreWeights = { functional: null, stability: null, a11y: null, security: null };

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

  const securityResult =
    input.security === undefined ? undefined : computeSecurityScore(input.security);
  const security = securityResult?.score ?? null;
  if (securityResult !== undefined && security === null)
    notes.push('Security score is n/a because the security scanner did not complete.');

  const baseWeights: ScoreWeights =
    input.security === undefined
      ? { functional: 0.5, stability: 0.3, a11y: 0.2, security: null }
      : { functional: 0.4, stability: 0.25, a11y: 0.15, security: 0.2 };
  const breakdownFor = (weights: ScoreWeights): ScoreBreakdown => ({
    baseWeights,
    weights,
    ...(securityResult === undefined ? {} : { security: securityResult.breakdown }),
  });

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
      breakdown: breakdownFor(NO_WEIGHTS),
    };
  }

  const subScores: Readonly<Record<keyof ScoreWeights, number | null>> = {
    functional,
    stability,
    a11y,
    security,
  };
  const keys: readonly (keyof ScoreWeights)[] = ['functional', 'stability', 'a11y', 'security'];
  const available = keys.filter((key) => subScores[key] !== null && baseWeights[key] !== null);
  const availableWeight = available.reduce((sum, key) => sum + (baseWeights[key] ?? 0), 0);
  const overall =
    available.reduce((sum, key) => sum + (subScores[key] ?? 0) * (baseWeights[key] ?? 0), 0) /
    availableWeight;
  const weightOf = (key: keyof ScoreWeights): number | null =>
    available.includes(key) ? roundScore((baseWeights[key] ?? 0) / availableWeight) : null;
  const weights: ScoreWeights = {
    functional: weightOf('functional'),
    stability: weightOf('stability'),
    a11y: weightOf('a11y'),
    security: weightOf('security'),
  };

  return {
    overall: roundScore(overall),
    functional: roundScore(functional),
    stability: roundScore(stability),
    a11y: roundScore(a11y),
    security: roundScore(security),
    notes,
    breakdown: breakdownFor(weights),
  };
}
