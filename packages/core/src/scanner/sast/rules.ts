import type { ScanCandidate, SecretMetadata } from '../types.js';

export const RULES = {
  'secrets.private-key': {
    severity: 'critical',
    confidence: 0.95,
    title: 'Private key material in source',
    hypothesis: 'A private key checked into the workspace can be copied and used by other parties.',
    recommendation:
      'Remove the key from source and rotate it. Load replacement keys from a secret store.',
  },
  'secrets.provider-token': {
    severity: 'critical',
    confidence: 0.9,
    title: 'Provider token in source',
    hypothesis: 'A hardcoded provider credential can grant unintended access to a service.',
    recommendation: 'Remove the credential and rotate it. Load credentials from a secret store.',
  },
  'secrets.high-entropy-literal': {
    severity: 'high',
    confidence: 0.6,
    title: 'Possible hardcoded credential',
    hypothesis: 'A high-entropy value assigned to a credential field may contain a secret.',
    recommendation: 'Load sensitive values from a secret store or environment variable.',
  },
  'code.eval-non-literal': {
    severity: 'high',
    confidence: 0.7,
    title: 'Dynamic JavaScript evaluation',
    hypothesis: 'A dynamic argument to eval or Function may allow unintended code execution.',
    recommendation: 'Replace dynamic evaluation with explicit logic or a purpose-built parser.',
  },
  'sql.string-concat': {
    severity: 'high',
    confidence: 0.7,
    title: 'Dynamically constructed SQL',
    hypothesis: 'Interpolated or concatenated data may alter the structure of a SQL statement.',
    recommendation:
      'Use placeholders with separately bound parameters or a parameterizing query builder.',
  },
  'exec.child-process-non-literal': {
    severity: 'high',
    confidence: 0.7,
    title: 'Dynamic child process invocation',
    hypothesis: 'A dynamic executable or shell argument may allow unintended command execution.',
    recommendation:
      'Select executables from a fixed allowlist and pass validated arguments without a shell.',
  },
  'xss.dangerously-set-inner-html': {
    severity: 'medium',
    confidence: 0.7,
    title: 'Dynamic HTML rendered without a recognized sanitizer',
    hypothesis: 'Dynamic raw HTML may execute unintended script in the browser.',
    recommendation: 'Render the value as text or sanitize the HTML with a trusted sanitizer.',
  },
  'cors.wildcard-with-credentials': {
    severity: 'high',
    confidence: 0.9,
    title: 'Wildcard CORS origin with credentials',
    hypothesis:
      'A wildcard origin conflicts with credentialed CORS and fails to restrict origins explicitly.',
    recommendation: 'Allow only explicit trusted origins when enabling credentialed CORS.',
  },
} as const satisfies Record<
  string,
  Pick<ScanCandidate, 'severity' | 'confidence' | 'title' | 'hypothesis' | 'recommendation'>
>;

export type RuleId = keyof typeof RULES;

/** A rule whose matches carry a secret literal and become `SecretScanCandidate`s. */
export type SecretRuleId = Extract<RuleId, `secrets.${string}`>;

export function isSecretRule(ruleId: RuleId): ruleId is SecretRuleId {
  return ruleId.startsWith('secrets.');
}

export interface RuleMatch {
  readonly ruleId: RuleId;
  readonly offset: number;
  readonly severity?: 'critical';
  readonly confidence?: number;
  readonly secret?: { readonly value: string; readonly metadata: SecretMetadata };
}

export interface SourceFile {
  readonly path: string;
  readonly content: string;
  readonly kind: 'code' | 'config' | 'key';
  readonly test: boolean;
  /**
   * Named like a minified bundle (`*.min.js`). Only content that really looks minified is then
   * treated as vendored (secret rules only); the name alone does not exempt code from the rules.
   */
  readonly minified?: boolean;
}

export interface ScanBatchResult {
  readonly candidates: ScanCandidate[];
  readonly secretValues: string[];
  readonly secretLimitHit: boolean;
  readonly codeFilesScanned: number;
  /** Non-test code files the rules could not analyse (NUL bytes, parse failure). */
  readonly codeFilesSkipped: number;
  readonly filesScanned: number;
  readonly filesSkipped: number;
}
