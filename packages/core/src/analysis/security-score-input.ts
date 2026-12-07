import type {
  FindingCategory,
  FindingSource,
  FindingVerification,
  ScannerSummary,
  Severity,
} from '@verdict/shared';
import type { ScoreSecurityFinding, ScoreSecurityInput, SecurityVerification } from './scorer.js';

/** The stored or in-memory finding fields the security sub-score reads. */
export interface SecurityScoreFindingRow {
  readonly source: FindingSource;
  readonly category: FindingCategory;
  readonly severity: Severity;
  readonly confidence: number;
  readonly ruleId: string | null;
  readonly target: string | null;
  readonly verification?: FindingVerification | null | undefined;
}

function mapVerification(row: SecurityScoreFindingRow): SecurityVerification {
  if (row.verification === 'deterministic') return 'deterministic';
  if (row.verification === 'llm_confirmed') return { kind: 'llm', confidence: row.confidence };
  if (row.verification === 'llm_rejected') return 'rejected';
  // unverified, null and absent are never counted.
  return 'unverified';
}

/**
 * Builds the scorer's security input. Quick runs (no scanner summary, or one that did not run
 * because of the mode) return `undefined`, which keeps the three-weight formula. Otherwise the
 * security score is available only when the scanner completed; incomplete or not-run scanners
 * give `completed: false` (n/a, renormalised).
 */
export function securityScoreInput(
  findings: readonly SecurityScoreFindingRow[],
  scanner:
    | (Pick<ScannerSummary, 'status' | 'reason'> & {
        readonly probes?: Pick<NonNullable<ScannerSummary['probes']>, 'status'> | undefined;
      })
    | null
    | undefined,
): ScoreSecurityInput | undefined {
  if (scanner === null || scanner === undefined) return undefined;
  if (scanner.status === 'not_run' && scanner.reason === 'quick_mode') return undefined;

  const completed = scanner.status === 'completed';
  const scored: ScoreSecurityFinding[] = [];
  for (const row of findings) {
    if (row.category !== 'security') continue;
    if (row.source !== 'scanner' && row.source !== 'probe') continue;
    if (row.ruleId === null || row.target === null) continue;
    scored.push({
      source: row.source,
      category: row.category,
      severity: row.severity,
      ruleId: row.ruleId,
      target: row.target,
      verification: mapVerification(row),
    });
  }
  return {
    completed,
    findings: completed ? scored : [],
    ...(scanner.probes === undefined ? {} : { probes: { status: scanner.probes.status } }),
  };
}
