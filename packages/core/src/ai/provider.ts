import type { z } from 'zod';

/** Adapter families Verdict speaks to (SPEC §3.5). */
export type ProviderAdapter = 'ollama' | 'openai-compatible' | 'anthropic';

/** Roles that pick their own profile and model. */
export type LlmRole = 'planner' | 'analyzer';

/** Why an inference request is made; recorded in `ai_runs.purpose`. */
export type LlmPurpose = 'calibrate' | 'plan' | 'generate' | 'analyze_failure' | 'verify_finding';

/** Where a profile's endpoint runs, which decides consent and the badge (SPEC §4.8). */
export type EndpointLocality = 'local' | 'user-trusted' | 'cloud';

export interface ModelInfo {
  readonly id: string;
  /** True when the model runs off the machine even though the endpoint is loopback (e.g. Ollama `-cloud`). */
  readonly cloudBacked: boolean;
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface TokenUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Generation time reported by the server, when it reports one (Ollama `eval_duration`). */
  readonly generationNs: number | null;
}

export interface StructuredRequest<T> {
  readonly purpose: LlmPurpose;
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  /** Name used for `json_schema.name` / the forced tool name. */
  readonly schemaName: string;
  readonly schema: z.ZodType<T>;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly signal: AbortSignal;
  /** Total deadline in ms, derived from the remaining phase/run budget (SPEC §3.5). */
  readonly deadlineMs: number;
  /** Abort when no bytes arrive for this long while streaming. */
  readonly idleTimeoutMs: number;
}

/** One streamed chunk of model output text (already redacted by the caller before emission). */
export interface StreamChunk {
  readonly text: string;
}

export interface StructuredStream {
  /** Raw text deltas in arrival order; feed them to the incremental JSON parser. */
  readonly chunks: AsyncIterable<StreamChunk>;
  /** Resolves when the stream ends; `usage` fields are null when the server did not report them. */
  readonly done: Promise<{ readonly usage: TokenUsage }>;
}

/**
 * The single provider abstraction (SPEC §3.5). Adapters never decide consent or
 * budgets themselves: the caller debits `LlmCallBudget` and checks consent first,
 * and every HTTP request goes through `SafeHttpClient`.
 */
export interface AIProvider {
  readonly adapter: ProviderAdapter;
  readonly origin: string;
  listModels(signal: AbortSignal): Promise<readonly ModelInfo[]>;
  /** Streams structured output; validation with Zod is the caller's job (constrained decoding is only an optimisation). */
  streamStructured<T>(request: StructuredRequest<T>): StructuredStream;
  /** Ollama only: loads the model with `keep_alive`; other adapters must not implement it. */
  warmUp?(model: string, signal: AbortSignal): Promise<void>;
}
