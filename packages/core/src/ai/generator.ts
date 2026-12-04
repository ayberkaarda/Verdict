// SpecGenerator (SPEC §3.5): streams `{ "specs": [ ... ] }` from the planner model. The
// incremental JSON parser emits each array element as soon as it closes; the element is validated
// (`LlmTestSpecSchema` + `SpecValidator`) and handed to the runner queue right away, so execution
// overlaps generation. Without an incremental mode (capability table) the batch is queued when the
// stream ends instead. A recoverable mid-stream failure keeps what was accepted and, if the counter
// allows, sends one debited retry that names the accepted specs; duplicates are dropped by the
// validator before queueing. An abort from the global deadline or cancel stops queueing at once.
import { z } from 'zod';
import { LlmTestSpecSchema, type TestSpec } from '@verdict/shared';
import type { Redactor } from '../security/redactor.js';
import { SpecRejectionReason, type SpecValidator } from '../testing/spec-validator.js';
import { AVG_SPEC_TOKENS } from './calibrator.js';
import type { GenerationOverlap } from './capabilities.js';
import {
  projectContent,
  promptPairHash,
  streamCall,
  type CallOutcome,
  type LlmCallContext,
  type LlmCallRecord,
  type LlmFailure,
  type PlanningContext,
  type TestPlan,
} from './planner.js';
import { PromptRegistry } from './prompts/registry.js';
import type { ChatMessage } from './provider.js';
import { StreamingJsonParser } from './streaming-json-parser.js';

/** The generator's LLM-facing output schema. */
export const SpecBatchSchema = z.object({ specs: z.array(LlmTestSpecSchema) });

/** A spec that passed validation; Verdict set its origin. */
export type GeneratedSpec = TestSpec & { readonly origin: 'llm' };

/** Rejections by reason; `over_limit` counts elements after the calibrated maxTests. */
export type RejectionCounts = Partial<Record<SpecRejectionReason | 'over_limit', number>>;

export interface GenerateOptions extends LlmCallContext {
  readonly context: PlanningContext;
  readonly plan: TestPlan;
  /** Remembers accepted specs across the retry, so duplicates are dropped. */
  readonly validator: SpecValidator;
  readonly overlap: GenerationOverlap;
  /** Called for each accepted spec as soon as it validates (at stream end when non-overlapped). */
  readonly onSpec: (spec: GeneratedSpec) => void;
  /** Aborted by the global deadline or cancel: nothing more is handed out. */
  readonly fatal: AbortSignal;
  /** Allow the one debited retry after a recoverable failure. Default true. */
  readonly retry?: boolean;
}

export interface GenerateResult {
  /** Elements the incremental parser emitted, across attempts. */
  readonly generated: number;
  readonly accepted: number;
  readonly rejected: RejectionCounts;
  readonly calls: readonly LlmCallRecord[];
  /** The failure that ended generation, or null when the batch was complete. */
  readonly failure: LlmFailure | null;
}

/** Output budget for a batch of `maxTests` specs. */
export function generateMaxOutputTokens(maxTests: number): number {
  return Math.min(16_384, Math.max(1_024, Math.ceil(maxTests * AVG_SPEC_TOKENS * 1.5) + 256));
}

/** Failures after which one retry can still help. */
function retryable(failure: LlmFailure, receivedText: boolean): boolean {
  switch (failure.kind) {
    case 'stream':
    case 'parse':
    case 'timeout':
      return true;
    case 'unreachable':
      // A connection that broke mid-stream; a provider that never answered stays unreachable.
      return receivedText;
    case 'http':
      return /\b(429|5\d\d)\b/.test(failure.message);
    case 'aborted':
    case 'budget':
    case 'refused':
      return false;
  }
}

export class SpecGenerator {
  private readonly registry: PromptRegistry;

  constructor(registry: PromptRegistry = new PromptRegistry()) {
    this.registry = registry;
  }

  /** The prompt hash recorded in `ai_runs` for generate calls. */
  get promptHash(): string {
    return promptPairHash(this.registry, 'generator.system', 'generator.user');
  }

  /** The redacted messages of a generate call. */
  messages(
    options: Pick<GenerateOptions, 'context' | 'plan' | 'maxInputTokens'>,
    redactor: Redactor,
    existing: readonly { readonly slug: string; readonly title: string }[],
  ): ChatMessage[] {
    return [
      { role: 'system', content: this.registry.render('generator.system', {}) },
      {
        role: 'user',
        content: this.registry.render('generator.user', {
          mode: options.context.mode,
          maxTests: options.context.maxTests,
          projectContent: projectContent(options.context, redactor, options.maxInputTokens),
          plan: redactor.redact(JSON.stringify(options.plan)),
          existingSpecs: redactor.redact(
            JSON.stringify(existing.map(({ slug, title }) => ({ slug, title }))),
          ),
        }),
      },
    ];
  }

  async generate(options: GenerateOptions): Promise<GenerateResult> {
    const maxTests = Math.max(1, options.context.maxTests);
    const accepted: GeneratedSpec[] = [];
    const rejected: RejectionCounts = {};
    const calls: LlmCallRecord[] = [];
    let generated = 0;
    let failure: LlmFailure | null = null;
    let retryOf: string | null = null;
    const count = (reason: SpecRejectionReason | 'over_limit'): void => {
      rejected[reason] = (rejected[reason] ?? 0) + 1;
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (options.budget.remaining < 1 || options.signal.aborted) break;
      const stop = new AbortController();
      const held: GeneratedSpec[] = [];
      const parser = new StreamingJsonParser({ key: 'specs' });
      const hand = (spec: GeneratedSpec): void => {
        if (options.fatal.aborted) return;
        options.onSpec(spec);
      };
      const onChunk = (text: string): void => {
        for (const value of parser.push(text)) {
          generated += 1;
          if (accepted.length >= maxTests) {
            count('over_limit');
            continue;
          }
          const result = options.validator.validate(value);
          if (!result.accepted) {
            count(result.reason);
            continue;
          }
          accepted.push(result.spec);
          if (options.overlap === 'overlapped') hand(result.spec);
          else held.push(result.spec);
          // Enough specs: stop paying for tokens nobody will run.
          if (accepted.length >= maxTests) stop.abort();
        }
      };
      const outcome: CallOutcome = await streamCall(options, {
        purpose: 'generate',
        schemaName: 'verdict_generate',
        schema: SpecBatchSchema,
        messages: this.messages(options, options.redactor, accepted),
        promptHash: this.promptHash,
        maxOutputTokens: generateMaxOutputTokens(maxTests - accepted.length),
        retryOf,
        stop: stop.signal,
        onChunk,
        parseOk: (_text, streamFailure) =>
          streamFailure === null && (stop.signal.aborted || parser.end()),
      });
      if (outcome.record !== null) calls.push(outcome.record);
      const documentOk = parser.end();
      // Non-overlapped: the batch is validated as it arrives and queued once the stream ended.
      // Specs validated before a recoverable failure are kept in either mode.
      for (const spec of held) hand(spec);

      const stopped = stop.signal.aborted;
      failure =
        outcome.failure ??
        (stopped || documentOk
          ? null
          : { kind: 'parse', message: 'the generated batch was not a complete JSON document' });
      if (failure === null || stopped || options.fatal.aborted) break;
      if (options.retry === false || outcome.record === null) break;
      if (accepted.length >= maxTests || !retryable(failure, outcome.text !== '')) break;
      retryOf = outcome.record.id;
    }
    return { generated, accepted: accepted.length, rejected, calls, failure };
  }
}
