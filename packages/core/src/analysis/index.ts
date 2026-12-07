export {
  computeHealthScore,
  type HealthScore,
  type ScoreAxeViolation,
  type ScoreInput,
  type ScorePage,
  type ScoreSecurityFinding,
  type ScoreSecurityInput,
  type ScoreTestResult,
  type SecurityVerification,
} from './scorer.js';
export * from './finding-schema.js';
export * from './failure-analyzer.js';
export * from './critic.js';
export * from './grouper.js';
export * from './known-failures/index.js';
export * from './stack/index.js';
export { securityScoreInput, type SecurityScoreFindingRow } from './security-score-input.js';
export { computeStoredRunScore, storedScoreInput } from './stored-score.js';
