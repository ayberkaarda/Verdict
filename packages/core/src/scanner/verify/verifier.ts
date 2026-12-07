// One `verify_finding` call per low-confidence scanner candidate (SPEC §7), modelled on the
// failure analyzer: the analyzer role, a redacted prompt, streamed tokens through the gate, and
// one debited retry after an answer that does not parse.
import {
  promptPairHash,
  streamCall,
  type CallOutcome,
  type LlmCallContext,
  type LlmCallRecord,
  type LlmFailure,
} from '../../ai/planner.js';
import { PromptRegistry } from '../../ai/prompts/registry.js';
import type { ChatMessage } from '../../ai/provider.js';
import type { ScanCandidate, VerifyContext, VerifyFindingInput, VerifyOutcome } from '../types.js';
import { applyVerification } from './apply.js';
import { isSecretCandidate, secretMetadata } from './context.js';
import {
  LlmVerificationSchema,
  parseVerification,
  VERIFICATION_SCHEMA_NAME,
  VERIFY_MAX_OUTPUT_TOKENS,
} from './schema.js';

const SLOT = 'VERDICT_CONTEXT_SLOT';

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export class Verifier {
  private readonly registry: PromptRegistry;

  constructor(registry: PromptRegistry = new PromptRegistry()) {
    this.registry = registry;
  }

  /** The prompt hash recorded in `ai_runs` for verify calls. */
  get promptHash(): string {
    return promptPairHash(this.registry, 'verifier.system', 'verifier.user');
  }

  /** The redacted messages of a verify call. */
  messages(
    candidate: ScanCandidate,
    contextText: string,
    redact: (text: string) => string,
  ): ChatMessage[] {
    const first = candidate.locations[0];
    const user = this.registry.render('verifier.user', {
      ruleId: redact(candidate.ruleId),
      severity: candidate.severity,
      confidence: candidate.confidence.toFixed(2),
      title: oneLine(redact(candidate.title)),
      hypothesis: oneLine(redact(candidate.hypothesis)),
      location:
        first === undefined
          ? 'none'
          : `${redact(first.path)}:${String(first.line)}:${String(first.column)}`,
      context: SLOT,
    });
    return [
      { role: 'system', content: this.registry.render('verifier.system', {}) },
      // The context is already redacted and escaped; the slot keeps the registry from encoding
      // the wrapper tag itself.
      { role: 'user', content: redact(user.replace(SLOT, () => contextText)) },
    ];
  }

  /**
   * One verify call; a parse failure gets one debited retry when the counter allows it. Never
   * throws for provider failures: they end in an `unverified` outcome.
   */
  async verify(ctx: LlmCallContext, input: VerifyFindingInput): Promise<VerifyOutcome> {
    // A secret candidate is shown its metadata only, whatever context the caller passed.
    const contextText = isSecretCandidate(input.candidate)
      ? secretMetadata(input.candidate, ctx.redactor).text
      : ((input as { readonly context?: VerifyContext }).context?.text ??
        secretMetadata(input.candidate, ctx.redactor).text);
    const messages = this.messages(input.candidate, contextText, (t) => ctx.redactor.redact(t));
    const calls: LlmCallRecord[] = [];
    let retryOf: string | null = null;
    let failure: LlmFailure = { kind: 'budget', message: 'no LLM call left for verification' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reserve = Math.max(0, input.reserveAfter ?? 0);
      if (ctx.budget.remaining < 1) break;
      if (attempt > 0 && ctx.budget.remaining < 1 + reserve) break;
      const outcome: CallOutcome = await streamCall(ctx, {
        purpose: 'verify_finding',
        schemaName: VERIFICATION_SCHEMA_NAME,
        schema: LlmVerificationSchema,
        messages,
        promptHash: this.promptHash,
        maxOutputTokens: VERIFY_MAX_OUTPUT_TOKENS,
        retryOf,
        parseOk: (text, streamFailure) =>
          streamFailure === null && parseVerification(text) !== null,
      });
      if (outcome.record !== null) calls.push(outcome.record);
      const answer = outcome.failure === null ? parseVerification(outcome.text) : null;
      if (answer !== null) {
        return applyVerification(input.candidate, answer, ctx.redactor, null, calls);
      }
      failure = outcome.failure ?? {
        kind: 'parse',
        message: 'the verdict did not match the schema',
      };
      // Only an answer that did not parse is retried; a provider failure is not.
      if (failure.kind !== 'parse' || outcome.record === null) break;
      retryOf = outcome.record.id;
    }
    return applyVerification(input.candidate, null, ctx.redactor, failure, calls);
  }
}

/** Verifies one candidate with the default prompt registry. */
export function verifyFinding(
  ctx: LlmCallContext,
  input: VerifyFindingInput,
): Promise<VerifyOutcome> {
  return new Verifier().verify(ctx, input);
}
