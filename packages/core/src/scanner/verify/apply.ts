// Applies a model verdict (or its absence) to a scanner candidate (SPEC §7).
import { VERIFY_CONFIDENCE_THRESHOLD, type ScanCandidate, type VerifyOutcome } from '../types.js';
import type { Redactor } from '../../security/redactor.js';
import type { LlmCallRecord, LlmFailure } from '../../ai/planner.js';
import type { LlmVerification } from './schema.js';

/** Characters of the rationale kept as an observation. */
export const RATIONALE_CHARS = 300;

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function cleanRationale(text: string, redactor: Redactor): string {
  const flat = redactor.redact(text).replace(/\s+/g, ' ').trim();
  return flat.length <= RATIONALE_CHARS ? flat : `${flat.slice(0, RATIONALE_CHARS - 1)}…`;
}

/**
 * Maps the model's answer onto the candidate: `vulnerable` is `llm_confirmed` with the model's
 * confidence, `not_vulnerable` is `llm_rejected` with min(original, 1 - confidence), and
 * `uncertain` or no answer leaves it `unverified` with its original confidence.
 */
export function applyVerification(
  candidate: ScanCandidate,
  answer: LlmVerification | null,
  redactor: Redactor,
  failure: LlmFailure | null,
  calls: readonly LlmCallRecord[],
): VerifyOutcome {
  if (answer === null) {
    return {
      verdict: null,
      verification: 'unverified',
      confidence: candidate.confidence,
      rationale: null,
      lines: [],
      failure,
      calls,
    };
  }
  const base = {
    verdict: answer.verdict,
    rationale: cleanRationale(answer.rationale, redactor),
    lines: (answer.lines ?? []).slice(0, 5),
    failure: null,
    calls,
  };
  switch (answer.verdict) {
    case 'vulnerable':
      return { ...base, verification: 'llm_confirmed', confidence: answer.confidence };
    case 'not_vulnerable':
      return {
        ...base,
        verification: 'llm_rejected',
        confidence: round(Math.min(candidate.confidence, 1 - answer.confidence)),
      };
    case 'uncertain':
      return { ...base, verification: 'unverified', confidence: candidate.confidence };
  }
}

/** Whether a verified candidate counts toward the security score (SPEC §7). */
export function verificationCounts(
  outcome: Pick<VerifyOutcome, 'verification' | 'confidence'>,
): boolean {
  return (
    outcome.verification === 'llm_confirmed' && outcome.confidence >= VERIFY_CONFIDENCE_THRESHOLD
  );
}
