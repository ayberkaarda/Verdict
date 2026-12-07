// LLM verification of low-confidence scanner candidates (SPEC §3.2, §7). Placeholder until the
// implementation lands; the signatures are final.
import type { LlmCallContext } from '../../ai/planner.js';
import type { PathPolicy } from '../../policy/path-policy.js';
import type { Redactor } from '../../security/redactor.js';
import type { ScanCandidate, VerifyContext, VerifyFindingInput, VerifyOutcome } from '../types.js';

/** Lines shown on each side of a candidate's first location. */
export const VERIFY_CONTEXT_LINES = 30;

/** Builds the redacted, token-capped context the verifier prompt shows for `candidate`. */
export const buildVerifyContext: (
  paths: PathPolicy,
  redactor: Redactor,
  candidate: ScanCandidate,
) => Promise<VerifyContext> = () => Promise.reject(new Error('not implemented'));

/** One `verify_finding` call (with one debited parse retry), applied to the candidate. */
export const verifyFinding: (
  ctx: LlmCallContext,
  input: VerifyFindingInput,
) => Promise<VerifyOutcome> = () => Promise.reject(new Error('not implemented'));
