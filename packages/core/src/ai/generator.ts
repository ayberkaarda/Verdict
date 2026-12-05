// SpecGenerator (SPEC §3.5): streams `{ "specs": [ ... ] }` from the planner model. The
// incremental JSON parser emits each array element as soon as it closes; the element is validated
// (`LlmTestSpecSchema` + `SpecValidator`) and handed to the runner queue right away, so execution
// overlaps generation. Without an incremental mode (capability table) the batch is queued when the
// stream ends instead. A recoverable mid-stream failure keeps what was accepted and, if the counter
// allows, sends one debited retry that names the accepted specs; duplicates are dropped by the
// validator before queueing. An abort from the global deadline or cancel stops queueing at once.
import { z } from 'zod';
import { LlmTestSpecSchema, type TestSpec } from '@verdict/shared';
import type { SpecIdentity } from '../memory/types.js';
import type { Redactor } from '../security/redactor.js';
import { SpecRejectionReason, type SpecValidator } from '../testing/spec-validator.js';
import { AVG_SPEC_TOKENS } from './calibrator.js';
import type { GenerationOverlap } from './capabilities.js';
import {
  DEFAULT_MAX_INPUT_TOKENS,
  fitInventory,
  promptPairHash,
  promptTokens,
  streamCall,
  type CallOutcome,
  type LlmCallContext,
  type LlmCallRecord,
  type LlmFailure,
  type PlanningContext,
  type TestPlan,
} from './planner.js';
import { PromptRegistry, type PromptName } from './prompts/registry.js';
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
  /**
   * Called for each accepted spec as soon as it validates, so it is registered at once. `deferred`
   * (non-overlapped mode): it may only run after {@link onRelease}.
   */
  readonly onSpec: (spec: GeneratedSpec, deferred: boolean) => void;
  /** Non-overlapped mode: the stream ended; the deferred specs may run now. */
  readonly onRelease?: () => void;
  /** Aborted by the global deadline or cancel: nothing more is handed out. */
  readonly fatal: AbortSignal;
  /** Allow the one debited retry after a recoverable failure. Default true. */
  readonly retry?: boolean;
  /**
   * Kept specs of the project (SPEC §3.4): their slugs and titles join the prompt's existing
   * specs, after the ones accepted in this call, so new specs do not duplicate them.
   */
  readonly existing?: readonly SpecIdentity[];
  /**
   * The prompt pair of the call; default the generator's own. ADAPTING (SPEC §4.7) sends its
   * follow-up request through {@link ADAPTIVE_PROMPTS} with the same variables.
   */
  readonly prompts?: GeneratorPrompts;
}

/** A system and user template pair rendered with the generator's variables. */
export interface GeneratorPrompts {
  readonly system: PromptName;
  readonly user: PromptName;
}

export const GENERATOR_PROMPTS: GeneratorPrompts = {
  system: 'generator.system',
  user: 'generator.user',
};

/** The adaptive follow-up request: the plan is the round's focus areas (SPEC §4.7). */
export const ADAPTIVE_PROMPTS: GeneratorPrompts = {
  system: 'adaptive.system',
  user: 'adaptive.user',
};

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
    return this.promptHashOf(GENERATOR_PROMPTS);
  }

  /** The prompt hash of a call with `prompts`. */
  promptHashOf(prompts: GeneratorPrompts): string {
    return promptPairHash(this.registry, prompts.system, prompts.user);
  }

  /**
   * The redacted messages of a generate call. The input budget covers the whole rendered prompt
   * (SPEC §3.5): the inventory is cut first, then the existing titles (kept specs are dropped
   * before this call's accepted ones), and only then the plan.
   */
  messages(
    options: Pick<GenerateOptions, 'context' | 'plan' | 'maxInputTokens' | 'prompts'>,
    redactor: Redactor,
    existing: readonly { readonly slug: string; readonly title: string }[],
  ): ChatMessage[] {
    const maxInputTokens = options.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
    const { context } = options;
    const prompts = options.prompts ?? GENERATOR_PROMPTS;
    const entries = existing.map(({ slug, title }) => ({ slug, title }));
    const render = (
      tests: readonly TestPlan['tests'][number][],
      titles: readonly { readonly slug: string; readonly title: string }[],
      inventory: string,
    ): ChatMessage[] => [
      { role: 'system', content: this.registry.render(prompts.system, {}) },
      {
        role: 'user',
        content: this.registry.render(prompts.user, {
          mode: context.mode,
          maxTests: context.maxTests,
          projectContent: inventory,
          plan: redactor.redact(JSON.stringify({ tests })),
          existingSpecs: redactor.redact(JSON.stringify(titles)),
        }),
      },
    ];
    const withInventory = (
      tests: readonly TestPlan['tests'][number][],
      titles: readonly { readonly slug: string; readonly title: string }[],
    ): ChatMessage[] =>
      fitInventory(context, redactor, maxInputTokens, (inventory) =>
        render(tests, titles, inventory),
      );
    const fits = (messages: readonly ChatMessage[]): boolean =>
      promptTokens(messages) <= maxInputTokens;

    let messages = withInventory(options.plan.tests, entries);
    if (fits(messages)) return messages;
    // Even without inventory it is too large: keep as many accepted titles as fit, then plan items.
    const titles = longestFitting(entries, (kept) => fits(withInventory(options.plan.tests, kept)));
    messages = withInventory(options.plan.tests, titles);
    if (fits(messages)) return messages;
    const tests = longestFitting(options.plan.tests, (kept) => fits(withInventory(kept, [])));
    return withInventory(tests, []);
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
      const parser = new StreamingJsonParser({ key: 'specs' });
      const deferred = options.overlap !== 'overlapped';
      const hand = (spec: GeneratedSpec): void => {
        if (options.fatal.aborted) return;
        options.onSpec(spec, deferred);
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
          // Registered at once in either mode; non-overlapped execution waits for the release.
          hand(result.spec);
          // Enough specs: stop paying for tokens nobody will run.
          if (accepted.length >= maxTests) stop.abort();
        }
      };
      const outcome: CallOutcome = await streamCall(options, {
        purpose: 'generate',
        schemaName: 'verdict_generate',
        schema: SpecBatchSchema,
        messages: this.messages(options, options.redactor, existingSpecs(accepted, options)),
        promptHash: this.promptHashOf(options.prompts ?? GENERATOR_PROMPTS),
        maxOutputTokens: generateMaxOutputTokens(maxTests - accepted.length),
        retryOf,
        stop: stop.signal,
        onChunk,
        parseOk: (_text, streamFailure) =>
          streamFailure === null && (stop.signal.aborted || parser.end()),
      });
      if (outcome.record !== null) calls.push(outcome.record);
      const documentOk = parser.end();
      // Non-overlapped: the batch was registered as it validated and runs once the stream ended.
      // Specs validated before a recoverable failure are kept in either mode.
      if (deferred && !options.fatal.aborted) options.onRelease?.();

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

/** Slugs and titles to avoid: this call's accepted specs first, then the kept ones not among them. */
function existingSpecs(
  accepted: readonly GeneratedSpec[],
  options: Pick<GenerateOptions, 'existing'>,
): { readonly slug: string; readonly title: string }[] {
  const out = accepted.map(({ slug, title }) => ({ slug, title }));
  const seen = new Set(out.map((entry) => entry.slug));
  for (const { slug, title } of options.existing ?? []) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push({ slug, title });
  }
  return out;
}

/** The longest prefix of `items` that `fits` accepts (fewer items always fit better). */
function longestFitting<T>(items: readonly T[], fits: (kept: readonly T[]) => boolean): T[] {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(items.slice(0, middle))) low = middle;
    else high = middle - 1;
  }
  return items.slice(0, low);
}
