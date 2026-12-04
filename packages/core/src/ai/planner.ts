// Planner (SPEC §3.2, §3.5): the project summary and the discovered route and page inventory go
// to the planner model in one call and come back as a Zod-validated `TestPlan`. A parse failure
// gets one debited retry; after that the caller takes its deterministic fallback (smoke specs
// only). The call plumbing shared with the SpecGenerator lives here too: payload redaction before
// anything leaves the process, the context budget, raw text handed to the caller for redacted
// `llm_token` events, and one `ai_runs` record per request that was actually sent.
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { TestCategorySchema, TestPrioritySchema, type RunMode } from '@verdict/shared';
import type { Redactor } from '../security/redactor.js';
import { BudgetExhaustedError, type LlmCallBudget } from './budget.js';
import { estimateTokens, measureThroughput } from './calibrator.js';
import { ProviderRefusedError } from './profiles/gate.js';
import { PromptRegistry, type PromptName } from './prompts/registry.js';
import type { AIProvider, ChatMessage, LlmPurpose, TokenUsage } from './provider.js';
import { ProviderError } from './providers/errors.js';

/** Default context budget per payload (SPEC §3.5). */
export const DEFAULT_MAX_INPUT_TOKENS = 6_000;
/** Output budget of the plan call. */
export const PLAN_MAX_OUTPUT_TOKENS = 4_096;

// ---------------------------------------------------------------- shared call plumbing

/** The role binding a call goes to: a provider already wrapped by its ProviderGate. */
export interface LlmTarget {
  readonly provider: AIProvider;
  readonly profileId: string;
  readonly model: string;
}

/** One `ai_runs` row (SPEC §3.5 Accounting). Never carries prompts or keys. */
export interface LlmCallRecord {
  readonly id: string;
  readonly purpose: LlmPurpose;
  readonly profileId: string;
  readonly providerOrigin: string;
  readonly model: string;
  readonly promptHash: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly usageReported: boolean;
  readonly latencyMs: number;
  readonly tokensPerSec: number | null;
  readonly parseOk: boolean;
  readonly retryOf: string | null;
}

/** What the orchestrator hands to the Planner and the SpecGenerator for one run. */
export interface LlmCallContext {
  readonly target: LlmTarget;
  /** The run's counter; the gate debits it, callers only check what is left. */
  readonly budget: LlmCallBudget;
  /** Masks payloads before they leave the process (SPEC §11.1). */
  readonly redactor: Redactor;
  /** Aborts the call: the phase sub-budget, the global deadline or cancel. */
  readonly signal: AbortSignal;
  /** Total deadline for a call starting now: min(phase sub-budget left, run deadline left). */
  readonly deadlineMs: () => number;
  /** Abort a stream when no byte arrives for this long. */
  readonly idleTimeoutMs: number;
  readonly maxInputTokens?: number;
  /** Raw model text in arrival order; the caller redacts it before emitting `llm_token`. */
  readonly onText?: (callId: string, purpose: LlmPurpose, text: string) => void;
  /** The call's stream has ended (flush any held-back text). */
  readonly onCallEnd?: (callId: string) => void;
  /** Every request that was sent, as an `ai_runs` record (not yet redacted). */
  readonly onRecord?: (record: LlmCallRecord) => void;
  readonly newId?: () => string;
  /** Monotonic clock in ms. */
  readonly monotonic?: () => number;
}

/** Why an LLM call did not produce a usable answer. */
export type LlmFailureKind =
  /** The counter was exhausted; nothing was sent. */
  | 'budget'
  /** The gate refused the request (consent, endpoint, origin); nothing was sent. */
  | 'refused'
  /** The provider could not be reached (connection refused, DNS, reset before an answer). */
  | 'unreachable'
  /** The call was aborted by its caller (deadline, cancel, sub-budget). */
  | 'aborted'
  | 'timeout'
  /** The provider answered with an error status. */
  | 'http'
  /** The stream broke or ended early after it had started. */
  | 'stream'
  /** The answer did not validate. */
  | 'parse';

export interface LlmFailure {
  readonly kind: LlmFailureKind;
  readonly message: string;
}

function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

/** Classifies an error thrown by a gated provider call. */
export function classifyLlmError(error: unknown): LlmFailure {
  const chain = causes(error);
  const budget = chain.find((entry) => entry instanceof BudgetExhaustedError);
  if (budget instanceof BudgetExhaustedError) return { kind: 'budget', message: budget.message };
  const refused = chain.find((entry) => entry instanceof ProviderRefusedError);
  if (refused instanceof ProviderRefusedError) return { kind: 'refused', message: refused.message };
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ProviderError) {
    switch (error.code) {
      case 'network':
        return { kind: 'unreachable', message };
      case 'aborted':
        return { kind: 'aborted', message };
      case 'timeout':
        return { kind: 'timeout', message };
      case 'http_status':
      case 'redirect_refused':
      case 'rejected_field':
      case 'refused':
        return { kind: 'http', message };
      case 'stream_error':
      case 'incomplete':
      case 'protocol':
        return { kind: 'stream', message };
    }
  }
  return { kind: 'stream', message };
}

/** True when a failure means the provider cannot be used at all for this run. */
export function isProviderUnavailable(failure: LlmFailure): boolean {
  return (
    failure.kind === 'unreachable' ||
    failure.kind === 'refused' ||
    (failure.kind === 'http' && /\b(401|403|404)\b/.test(failure.message))
  );
}

/** The `ai_runs.prompt_hash` of a system + user template pair. */
export function promptPairHash(
  registry: PromptRegistry,
  system: PromptName,
  user: PromptName,
): string {
  return createHash('sha256')
    .update(registry.hash(system))
    .update('\n')
    .update(registry.hash(user))
    .digest('hex');
}

export interface StructuredCall<T> {
  readonly purpose: LlmPurpose;
  readonly schemaName: string;
  readonly schema: z.ZodType<T>;
  readonly messages: readonly ChatMessage[];
  readonly promptHash: string;
  readonly maxOutputTokens: number;
  readonly retryOf: string | null;
  /** Extra abort (for example: enough specs accepted); a stop is not a failure. */
  readonly stop?: AbortSignal;
  /** Called with every text delta; the generator feeds its incremental parser here. */
  readonly onChunk?: (text: string) => void;
  /** Decides `parse_ok` once the stream has ended. */
  readonly parseOk: (text: string, failure: LlmFailure | null) => boolean;
}

export interface CallOutcome {
  /** Null when nothing was sent (budget exhausted or the gate refused). */
  readonly record: LlmCallRecord | null;
  readonly text: string;
  /** Null when the stream completed (or was stopped on purpose). */
  readonly failure: LlmFailure | null;
}

/**
 * Sends one structured request through the gated provider and reads its stream to the end. The
 * messages must already be redacted. Never throws for provider failures; it reports them.
 */
export async function streamCall<T>(
  ctx: LlmCallContext,
  call: StructuredCall<T>,
): Promise<CallOutcome> {
  const monotonic = ctx.monotonic ?? (() => performance.now());
  const id = (ctx.newId ?? randomUUID)();
  const usedBefore = ctx.budget.used;
  const signal = call.stop === undefined ? ctx.signal : AbortSignal.any([ctx.signal, call.stop]);
  const startedAt = monotonic();
  let text = '';
  let firstChunkAt: number | null = null;
  let lastChunkAt: number | null = null;
  let usage: TokenUsage | null = null;
  let failure: LlmFailure | null = null;
  try {
    const stream = ctx.target.provider.streamStructured({
      purpose: call.purpose,
      model: ctx.target.model,
      messages: call.messages,
      schemaName: call.schemaName,
      schema: call.schema,
      maxOutputTokens: call.maxOutputTokens,
      temperature: 0,
      signal,
      deadlineMs: Math.max(1, Math.floor(ctx.deadlineMs())),
      idleTimeoutMs: ctx.idleTimeoutMs,
    });
    try {
      for await (const chunk of stream.chunks) {
        if (chunk.text === '') continue;
        const at = monotonic();
        firstChunkAt ??= at;
        lastChunkAt = at;
        text += chunk.text;
        ctx.onText?.(id, call.purpose, chunk.text);
        call.onChunk?.(chunk.text);
      }
      usage = (await stream.done).usage;
    } finally {
      stream.done.catch(() => undefined);
    }
  } catch (error) {
    failure = call.stop?.aborted === true && !ctx.signal.aborted ? null : classifyLlmError(error);
  } finally {
    ctx.onCallEnd?.(id);
  }
  const endedAt = monotonic();
  // Every debit is one HTTP attempt that left the process; an adapter may send more than one per
  // call (a structured-output fallback, a retry). A request the gate refused or could not debit
  // never left: no `ai_runs` row.
  const attempts = ctx.budget
    .debits()
    .slice(usedBefore)
    .filter((debit) => debit.purpose === null || debit.purpose === call.purpose).length;
  if (attempts === 0 || failure?.kind === 'budget' || failure?.kind === 'refused') {
    return { record: null, text, failure };
  }
  // The earlier attempts of this call get their own rows, each linked to the one before it; the
  // last attempt carries the call's outcome.
  let retryOf = call.retryOf;
  for (let attempt = 1; attempt < attempts; attempt += 1) {
    const earlier: LlmCallRecord = {
      id: (ctx.newId ?? randomUUID)(),
      purpose: call.purpose,
      profileId: ctx.target.profileId,
      providerOrigin: ctx.target.provider.origin,
      model: ctx.target.model,
      promptHash: call.promptHash,
      inputTokens: null,
      outputTokens: null,
      usageReported: false,
      latencyMs: 0,
      tokensPerSec: null,
      parseOk: false,
      retryOf,
    };
    ctx.onRecord?.(earlier);
    retryOf = earlier.id;
  }
  const throughput =
    text === ''
      ? null
      : measureThroughput({
          adapter: ctx.target.provider.adapter,
          usage,
          text,
          startedAt,
          firstChunkAt,
          lastChunkAt,
          endedAt,
        });
  const record: LlmCallRecord = {
    id,
    purpose: call.purpose,
    profileId: ctx.target.profileId,
    providerOrigin: ctx.target.provider.origin,
    model: ctx.target.model,
    promptHash: call.promptHash,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    usageReported: usage?.outputTokens !== null && usage?.outputTokens !== undefined,
    latencyMs: Math.max(0, Math.round(endedAt - startedAt)),
    tokensPerSec: throughput?.tokensPerSec ?? null,
    parseOk: call.parseOk(text, failure),
    retryOf,
  };
  ctx.onRecord?.(record);
  return { record, text, failure };
}

// ---------------------------------------------------------------- planning context

/** A crawled page as the planner sees it (already redacted by the crawler). */
export interface PlannedPage {
  readonly url: string;
  readonly title: string | null;
  readonly status: number | null;
}

/** What the model gets to see about the project: summary plus route and page inventory. */
export interface PlanningContext {
  readonly mode: RunMode;
  /** Calibrated `maxTests` (SPEC §3.5). */
  readonly maxTests: number;
  readonly projectName: string | null;
  /** Route paths found in the source. */
  readonly routes: readonly string[];
  /** Pages the crawler has finished so far. */
  readonly pages: readonly PlannedPage[];
}

function pathOf(url: string): string {
  const parsed = URL.parse(url);
  return parsed === null ? url : `${parsed.pathname}${parsed.search}`;
}

/**
 * The project content for a prompt, redacted as a whole and then fitted into the context budget
 * (SPEC §3.5): inventory lines are kept in order until the estimate would exceed the budget, and
 * the rest is summarised as a count. Redaction runs before truncation, so no partial secret is
 * left behind.
 */
export function projectContent(
  context: PlanningContext,
  redactor: Redactor,
  maxInputTokens: number = DEFAULT_MAX_INPUT_TOKENS,
): string {
  return inventoryWithin(context, redactor, Math.max(64, maxInputTokens));
}

/** What a prompt says when no inventory line fits its budget. */
const INVENTORY_OMITTED = 'Inventory omitted (context budget)';

/** The estimated tokens of a whole rendered prompt. */
export function promptTokens(messages: readonly ChatMessage[]): number {
  return estimateTokens(messages.map((message) => message.content).join('\n'));
}

/**
 * Renders a prompt whose inventory gets what is left of `maxInputTokens` after everything else in
 * the final rendered messages (templates, plan, titles), so the whole payload fits the budget
 * (SPEC §3.5). `render` receives the inventory text.
 */
export function fitInventory(
  context: PlanningContext,
  redactor: Redactor,
  maxInputTokens: number,
  render: (inventory: string) => ChatMessage[],
): ChatMessage[] {
  const fixed = promptTokens(render(INVENTORY_OMITTED));
  let budget = maxInputTokens - fixed;
  for (let round = 0; round < 8 && budget > 0; round += 1) {
    const messages = render(inventoryWithin(context, redactor, budget));
    const over = promptTokens(messages) - maxInputTokens;
    if (over <= 0) return messages;
    budget -= over + 8;
  }
  return render(INVENTORY_OMITTED);
}

function inventoryWithin(context: PlanningContext, redactor: Redactor, budget: number): string {
  const head = [`Project: ${context.projectName ?? 'unknown'}`];
  const routes = [...new Set(context.routes)];
  const pages = context.pages.map(
    (page) =>
      `- ${pathOf(page.url)} (HTTP ${page.status === null ? 'none' : String(page.status)})${page.title === null || page.title === '' ? '' : ` title: ${page.title}`}`,
  );
  const sections: { readonly title: string; readonly lines: readonly string[] }[] = [
    {
      title: `Routes found in the source (${String(routes.length)}):`,
      lines: routes.map((r) => `- ${r}`),
    },
    { title: `Crawled pages (${String(pages.length)}):`, lines: pages },
  ];
  const redact = (text: string): string => redactor.redact(text);
  const out: string[] = head.map(redact);
  let tokens = estimateTokens(out.join('\n'));
  for (const section of sections) {
    const title = redact(section.title);
    out.push(title);
    tokens += estimateTokens(title) + 1;
    let kept = 0;
    for (const raw of section.lines) {
      const line = redact(raw);
      const cost = estimateTokens(line) + 1;
      if (tokens + cost > budget) break;
      out.push(line);
      tokens += cost;
      kept += 1;
    }
    if (kept < section.lines.length) {
      const note = `- ... ${String(section.lines.length - kept)} more omitted (context budget)`;
      out.push(note);
      tokens += estimateTokens(note) + 1;
    }
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- planner

/** One planned test. The generator turns these into TestSpecs; it never runs a plan directly. */
export const TestPlanItemSchema = z.object({
  title: z.string().min(1).max(120),
  category: TestCategorySchema,
  priority: TestPrioritySchema,
  /** The relative path the test starts from. */
  entryPath: z.string().min(1).max(300),
  /** What the test proves, in one sentence. */
  goal: z.string().min(1).max(300),
  requiresAuth: z.boolean(),
});
export type TestPlanItem = z.infer<typeof TestPlanItemSchema>;

/** The planner's LLM-facing output schema. */
export const TestPlanSchema = z.object({ tests: z.array(TestPlanItemSchema).max(200) });
export type TestPlan = z.infer<typeof TestPlanSchema>;

export type PlanOutcome =
  | { readonly ok: true; readonly plan: TestPlan; readonly calls: readonly LlmCallRecord[] }
  | { readonly ok: false; readonly failure: LlmFailure; readonly calls: readonly LlmCallRecord[] };

export interface PlanOptions extends LlmCallContext {
  readonly context: PlanningContext;
  /**
   * Calls that must stay available after planning (the generate call). A retry is only sent when
   * the counter still has room for it and for these.
   */
  readonly reserveAfter?: number;
}

/** Parses the complete answer of a plan call. */
export function parsePlan(text: string): TestPlan | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = TestPlanSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export class Planner {
  private readonly registry: PromptRegistry;

  constructor(registry: PromptRegistry = new PromptRegistry()) {
    this.registry = registry;
  }

  /** The prompt hash recorded in `ai_runs` for plan calls. */
  get promptHash(): string {
    return promptPairHash(this.registry, 'planner.system', 'planner.user');
  }

  /** The redacted messages of a plan call. */
  messages(
    context: PlanningContext,
    redactor: Redactor,
    maxInputTokens: number = DEFAULT_MAX_INPUT_TOKENS,
  ): ChatMessage[] {
    // The budget covers the whole rendered prompt, templates included (SPEC §3.5).
    return fitInventory(context, redactor, maxInputTokens, (inventory) => [
      { role: 'system', content: this.registry.render('planner.system', {}) },
      {
        role: 'user',
        content: this.registry.render('planner.user', {
          mode: context.mode,
          maxTests: context.maxTests,
          projectContent: inventory,
        }),
      },
    ]);
  }

  /**
   * One plan call; a parse failure gets one debited retry when the counter allows it. Returns the
   * plan, or the failure the caller falls back from (smoke specs only).
   */
  async plan(options: PlanOptions): Promise<PlanOutcome> {
    const messages = this.messages(options.context, options.redactor, options.maxInputTokens);
    const calls: LlmCallRecord[] = [];
    let retryOf: string | null = null;
    let failure: LlmFailure = { kind: 'budget', message: 'no LLM call left for planning' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reserve = Math.max(0, options.reserveAfter ?? 0);
      if (attempt > 0 && options.budget.remaining < 1 + reserve) break;
      if (options.budget.remaining < 1) break;
      const outcome: CallOutcome = await streamCall(options, {
        purpose: 'plan',
        schemaName: 'verdict_plan',
        schema: TestPlanSchema,
        messages,
        promptHash: this.promptHash,
        maxOutputTokens: PLAN_MAX_OUTPUT_TOKENS,
        retryOf,
        parseOk: (text, streamFailure) => streamFailure === null && parsePlan(text) !== null,
      });
      if (outcome.record !== null) calls.push(outcome.record);
      const parsed = outcome.failure === null ? parsePlan(outcome.text) : null;
      if (outcome.failure === null && parsed !== null) {
        const tests = parsed.tests.slice(0, Math.max(1, options.context.maxTests));
        return { ok: true, plan: { tests }, calls };
      }
      failure = outcome.failure ?? { kind: 'parse', message: 'the plan did not match the schema' };
      // Only an answer that did not parse is retried; a provider failure is not.
      if (failure.kind !== 'parse' || outcome.record === null) break;
      retryOf = outcome.record.id;
    }
    return { ok: false, failure, calls };
  }
}
