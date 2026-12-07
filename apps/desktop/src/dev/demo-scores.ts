/**
 * Development fixture: health scores recorded from the engine's scorer
 * (`packages/core/src/analysis/scorer.ts`), keyed by the exact scorer input the demo run builds.
 * The renderer never computes a score: it looks the demo's input up here.
 *
 * `demo-scores.json` holds `{ input, score }` pairs. `packages/core/test/analysis/demo-scores.test.ts`
 * recomputes every pair with the real scorer, so a recorded score cannot drift from the formula;
 * with `VERDICT_RECORD_DEMO_SCORES=1` it rewrites the scores. `apps/desktop/test/demo-scores.test.ts`
 * checks that every input the preview's runs build is recorded; with the same variable it appends
 * the missing inputs (scored by the core test on its next recording run).
 */
import type { HealthScore, Severity, TestPriority, TestResultSummary } from '../engine/run-events';
import type { SecurityFindingInfo } from '../ui/security';
import recorded from './demo-scores.json';

/** The scorer's input (`ScoreInput` in the engine), as the demo builds it. */
export interface DemoScoreInput {
  tests: { priority: TestPriority; status: TestResultSummary['status'] }[];
  pages: {
    id: string;
    pageError: boolean;
    axeStatus: 'ok';
    axeViolations: { ruleId: string; impact: 'serious' }[];
  }[];
  security?: {
    completed: boolean;
    findings: {
      source: 'scanner' | 'probe';
      category: 'security';
      severity: Severity;
      ruleId: string;
      target: string;
      verification:
        'deterministic' | { kind: 'llm'; confidence: number } | 'unverified' | 'rejected';
    }[];
    /** Deep runs: how PROBING ended (incomplete marks security partial). */
    probes?: { status: 'completed' | 'incomplete' | 'not_run' };
  };
}

export interface DemoScoreEntry {
  input: DemoScoreInput;
  score: HealthScore | null;
}

const entries = (recorded as unknown as { entries: DemoScoreEntry[] }).entries;
const table = new Map(entries.map((entry) => [JSON.stringify(entry.input), entry.score]));
const misses = new Map<string, { input: DemoScoreInput; final: boolean }>();

/**
 * The recorded score for this input; null (and remembered as missing) when none is recorded.
 * `final` marks a run's final score, which every demo run must have; provisional scores after
 * each test are recorded for the default run only and are left out of the stream otherwise.
 */
export function recordedDemoScore(input: DemoScoreInput, final: boolean): HealthScore | null {
  const key = JSON.stringify(input);
  const score = table.get(key) ?? null;
  if (score === null) {
    const known = misses.get(key);
    misses.set(key, { input, final: final || known?.final === true });
  }
  return score;
}

/** Inputs looked up without a recorded score since the last `clearMissingDemoScores()`. */
export function missingDemoScores(): { input: DemoScoreInput; final: boolean }[] {
  return [...misses.values()];
}

export function clearMissingDemoScores(): void {
  misses.clear();
}

/** One demo page as the scorer sees it: `serious` distinct serious axe violations. */
export function demoScorePage(
  index: number,
  pageError: boolean,
  serious: number,
): DemoScoreInput['pages'][number] {
  return {
    id: `page-${String(index)}`,
    pageError,
    axeStatus: 'ok',
    axeViolations: Array.from({ length: serious }, (_, rule) => ({
      ruleId: `serious-${String(rule)}`,
      impact: 'serious' as const,
    })),
  };
}

/**
 * The security part of the scorer's input, mapped the way the engine maps stored findings
 * (`securityScoreInput`): an incomplete scan scores nothing.
 */
export function demoSecurityInput(
  findings: readonly SecurityFindingInfo[],
  completed: boolean,
  probes?: 'completed' | 'incomplete' | 'not_run',
): NonNullable<DemoScoreInput['security']> {
  const probed = probes === undefined ? {} : { probes: { status: probes } };
  if (!completed) {
    return { completed: false, findings: [], ...probed };
  }
  return {
    completed: true,
    ...probed,
    findings: findings.flatMap((finding) =>
      finding.category === 'security' &&
      (finding.source === 'scanner' || finding.source === 'probe') &&
      finding.ruleId !== null &&
      finding.target !== null
        ? [
            {
              source: finding.source,
              category: 'security' as const,
              severity: finding.severity,
              ruleId: finding.ruleId,
              target: finding.target,
              verification:
                finding.verification === 'deterministic'
                  ? ('deterministic' as const)
                  : finding.verification === 'llm_confirmed'
                    ? { kind: 'llm' as const, confidence: finding.confidence }
                    : finding.verification === 'llm_rejected'
                      ? ('rejected' as const)
                      : ('unverified' as const),
            },
          ]
        : [],
    ),
  };
}
