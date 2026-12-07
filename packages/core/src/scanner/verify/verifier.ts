import { randomUUID } from 'node:crypto';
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
import type { ScanCandidate, VerifyFindingInput, VerifyOutcome } from '../types.js';
import { applyVerification } from './apply.js';
import { escapeMarkup, secretMetadata } from './context.js';
import {
  LlmVerificationSchema,
  parseVerification,
  VERIFICATION_SCHEMA_NAME,
  VERIFY_MAX_OUTPUT_TOKENS,
} from './schema.js';

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function isVerifyDebit(debit: { readonly purpose: string | null }): boolean {
  return debit.purpose === null || debit.purpose === 'verify_finding';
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

  /** The `ai_runs` row of a request that was sent but whose outcome was lost to a refusal. */
  private sentRecord(ctx: LlmCallContext, retryOf: string | null): LlmCallRecord {
    return {
      id: (ctx.newId ?? randomUUID)(),
      purpose: 'verify_finding',
      profileId: ctx.target.profileId,
      providerOrigin: ctx.target.provider.origin,
      model: ctx.target.model,
      promptHash: this.promptHash,
      inputTokens: null,
      outputTokens: null,
      usageReported: false,
      latencyMs: 0,
      tokensPerSec: null,
      parseOk: false,
      retryOf,
    };
  }

  /** The redacted messages of a verify call. */
  messages(
    candidate: ScanCandidate,
    contextText: string,
    redact: (text: string) => string,
  ): ChatMessage[] {
    const first = candidate.locations[0];
    const user = this.registry.render('verifier.user', {
      severity: candidate.severity,
      confidence: candidate.confidence.toFixed(2),
    });
    // Everything derived from the project goes into escaped data blocks after the instructions.
    const finding = [
      `Rule: ${JSON.stringify(redact(candidate.ruleId))}`,
      `Finding: ${JSON.stringify(oneLine(redact(candidate.title)))}`,
      `Claim: ${JSON.stringify(oneLine(redact(candidate.hypothesis)))}`,
      `Location: ${first === undefined ? 'none' : `${JSON.stringify(redact(first.path))}, line ${String(first.line)}, column ${String(first.column)}`}`,
    ].join('\n');
    const block = `<untrusted_project_content>\n${escapeMarkup(finding)}\n</untrusted_project_content>`;
    return [
      { role: 'system', content: this.registry.render('verifier.system', {}) },
      // The context is already redacted and escaped; it is appended, never substituted.
      { role: 'user', content: redact(`${user}\n${block}\n\n${contextText}`) },
    ];
  }

  /**
   * One verify call; a parse failure gets one debited retry when the counter allows it. Never
   * throws for provider failures: they end in an `unverified` outcome.
   */
  async verify(ctx: LlmCallContext, input: VerifyFindingInput): Promise<VerifyOutcome> {
    // A secret variant has no context field: it is shown its metadata only.
    const contextText =
      input.kind === 'secret'
        ? secretMetadata(input.candidate, ctx.redactor).text
        : input.context.text;
    const messages = this.messages(input.candidate, contextText, (t) => ctx.redactor.redact(t));
    const calls: LlmCallRecord[] = [];
    let retryOf: string | null = null;
    let failure: LlmFailure = { kind: 'budget', message: 'no LLM call left for verification' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reserve = Math.max(0, input.reserveAfter ?? 0);
      if (ctx.budget.remaining < 1) break;
      if (attempt > 0 && ctx.budget.remaining < 1 + reserve) break;
      const usedBefore = ctx.budget.used;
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
      let record = outcome.record;
      if (record === null && ctx.budget.debits().slice(usedBefore).some(isVerifyDebit)) {
        // A request left the process but a later fallback attempt was refused: keep its row.
        record = this.sentRecord(ctx, retryOf);
        ctx.onRecord?.(record);
      }
      if (record !== null) calls.push(record);
      const answer = outcome.failure === null ? parseVerification(outcome.text) : null;
      if (answer !== null) {
        return applyVerification(input.candidate, answer, ctx.redactor, null, calls);
      }
      failure = outcome.failure ?? {
        kind: 'parse',
        message: 'the verdict did not match the schema',
      };
      // Only an answer that did not parse is retried; a provider failure is not.
      if (failure.kind !== 'parse' || record === null) break;
      retryOf = record.id;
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
