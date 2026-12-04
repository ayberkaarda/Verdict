// Capability table (SPEC §3.5). Chat Completions compatibility does not imply that every feature
// combination works, so Verdict records per profile and model which modes a server accepts.
// Built-in server kinds ship known values; anything unknown is learned from the one debited
// fallback retry an adapter makes when a server rejects an optional field. When no supported mode
// streams a batch incrementally, generation runs non-overlapped.

/**
 * The kind of server behind a profile. A superset of the built-in profile kinds: custom profiles
 * may name the server they point at (llama.cpp `llama-server`, vLLM, Mistral) to pick up its
 * known values.
 */
export type ProviderServerKind =
  | 'ollama'
  | 'lmstudio'
  | 'llamacpp'
  | 'vllm'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'groq'
  | 'openrouter'
  | 'mistral'
  | 'custom';

/** Identifies the profile a capability entry belongs to. */
export interface CapabilityProfileRef {
  readonly id: string;
  readonly kind: ProviderServerKind;
}

/** Feature flags; `null` means unknown (try the preferred mode and learn from the answer). */
export interface ModelCapabilities {
  /** OpenAI-compatible: `stream: true` together with a strict `json_schema` response format. */
  readonly streamingStrictSchema: boolean | null;
  /** OpenAI-compatible: `stream_options.include_usage` is accepted. */
  readonly streamUsageOption: boolean | null;
  /** `temperature` is accepted (some reasoning models refuse it). */
  readonly temperature: boolean | null;
  /** Anthropic: a forced `tool_choice` is accepted. */
  readonly forcedToolChoice: boolean | null;
  /** Anthropic: native JSON-schema output (`output_config.format`) is accepted. */
  readonly nativeJsonOutput: boolean | null;
  /** Anthropic: forced tool input streams incrementally (fine-grained tool streaming). */
  readonly toolInputStreaming: boolean | null;
  /** Output arrives incrementally in the mode used, so execution can overlap generation. */
  readonly incrementalStreaming: boolean | null;
  /** Ollama only: a no-completion `keep_alive` warm-up request is supported. */
  readonly keepAlive: boolean;
}

/** The flags an adapter learns at run time. `keepAlive` is a property of the adapter, not learned. */
export type LearnedCapabilities = Partial<Omit<ModelCapabilities, 'keepAlive'>>;

export interface CapabilityEntry {
  readonly profileId: string;
  readonly model: string;
  readonly learned: LearnedCapabilities;
}

export type GenerationOverlap = 'overlapped' | 'non-overlapped';

const UNKNOWN: Omit<ModelCapabilities, 'keepAlive'> = {
  streamingStrictSchema: null,
  streamUsageOption: null,
  temperature: null,
  forcedToolChoice: null,
  nativeJsonOutput: null,
  toolInputStreaming: null,
  incrementalStreaming: null,
};

// Anthropic models that refuse a forced `tool_choice` (`any` / `tool`) and use native JSON output.
const ANTHROPIC_NO_FORCED_TOOL = /^claude-(opus-5-5|sonnet-5-5|fable-5-[1-9]|mythos-5-[1-9])/;
// Anthropic models that refuse sampling parameters (`temperature`, `top_p`, `top_k`).
const ANTHROPIC_NO_SAMPLING =
  /^claude-(opus-4-[7-9]|opus-[5-9]|sonnet-[5-9]|haiku-[5-9]|fable|mythos)/;
// OpenAI reasoning models that refuse a non-default `temperature`.
const OPENAI_NO_TEMPERATURE = /^(o[1-9]|gpt-5)/;

/** The values a built-in server kind ships with, before anything is learned. */
export function knownCapabilities(kind: ProviderServerKind, model: string): ModelCapabilities {
  const id = model.trim().toLowerCase();
  switch (kind) {
    case 'ollama':
      return { ...UNKNOWN, keepAlive: true };
    case 'groq':
      // Groq does not accept streaming together with a strict schema: generation uses
      // streaming JSON mode with the schema in the system prompt and local Zod validation.
      return { ...UNKNOWN, streamingStrictSchema: false, keepAlive: false };
    case 'openai':
      return {
        ...UNKNOWN,
        temperature: OPENAI_NO_TEMPERATURE.test(id) ? false : null,
        keepAlive: false,
      };
    case 'anthropic': {
      const forced = !ANTHROPIC_NO_FORCED_TOOL.test(id);
      return {
        ...UNKNOWN,
        forcedToolChoice: forced ? null : false,
        // Models without forced tool use support the native JSON-schema output mode.
        nativeJsonOutput: forced ? null : true,
        temperature: ANTHROPIC_NO_SAMPLING.test(id) ? false : null,
        keepAlive: false,
      };
    }
    case 'lmstudio':
    case 'llamacpp':
    case 'vllm':
    case 'gemini':
    case 'openrouter':
    case 'mistral':
    case 'custom':
      return { ...UNKNOWN, keepAlive: false };
  }
}

function keyOf(profileId: string, model: string): string {
  return `${profileId}\u0000${model}`;
}

/**
 * Per profile and model capability values: known values for the server kind, overridden by what
 * was learned. Learned entries can be exported and restored so they survive restarts.
 */
export class CapabilityTable {
  readonly #learned = new Map<string, CapabilityEntry>();

  constructor(entries: Iterable<CapabilityEntry> = []) {
    for (const entry of entries) {
      this.#learned.set(keyOf(entry.profileId, entry.model), {
        profileId: entry.profileId,
        model: entry.model,
        learned: { ...entry.learned },
      });
    }
  }

  get(profile: CapabilityProfileRef, model: string): ModelCapabilities {
    const known = knownCapabilities(profile.kind, model);
    const learned = this.#learned.get(keyOf(profile.id, model))?.learned ?? {};
    const merged: { -readonly [K in keyof ModelCapabilities]: ModelCapabilities[K] } = {
      ...known,
    };
    for (const [name, value] of Object.entries(learned) as [
      keyof LearnedCapabilities,
      boolean | null | undefined,
    ][]) {
      if (value !== undefined) merged[name] = value;
    }
    return merged;
  }

  /** Records values an adapter observed; later calls override earlier ones flag by flag. */
  record(profile: CapabilityProfileRef, model: string, values: LearnedCapabilities): void {
    const key = keyOf(profile.id, model);
    const previous = this.#learned.get(key)?.learned ?? {};
    this.#learned.set(key, { profileId: profile.id, model, learned: { ...previous, ...values } });
  }

  /** Overlapped unless the mode in use is known not to stream a batch incrementally. */
  generationMode(profile: CapabilityProfileRef, model: string): GenerationOverlap {
    return this.get(profile, model).incrementalStreaming === false
      ? 'non-overlapped'
      : 'overlapped';
  }

  /** The learned entries, for persistence. */
  entries(): CapabilityEntry[] {
    return [...this.#learned.values()].map((entry) => ({
      profileId: entry.profileId,
      model: entry.model,
      learned: { ...entry.learned },
    }));
  }
}
