// OpenAICompatibleProvider (SPEC §3.5): any server that implements Chat Completions (OpenAI,
// Gemini's OpenAI-compatible endpoint, Groq, OpenRouter, Mistral, LM Studio, llama.cpp
// `llama-server`, vLLM). Structured output is a strict `json_schema` response format streamed as
// server-sent events with usage requested in the stream. A rejected optional field is retried once
// without it (`json_schema` falls back to `json_object` plus the schema in the system prompt);
// `stream` is never dropped. These servers have no `keep_alive`, so there is no `warmUp`.
// The strict schema is the OpenAI-compatible wire form of the Zod schema (every property
// required, optional ones nullable); the `null` members that form forces are removed from the
// streamed text, so the caller validates with the original Zod schema. A `finish_reason` other
// than a normal stop, or a refusal, fails the stream instead of completing it.
import { CapabilityTable } from '../capabilities.js';
import type {
  AIProvider,
  ModelInfo,
  StructuredRequest,
  StructuredStream,
  TokenUsage,
} from '../provider.js';
import { ProviderError, streamError, toProviderError } from './errors.js';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  OverlapEvidence,
  ProviderTransport,
  defaultMonotonic,
  errorMessageOf,
  registerProviderHttp,
  rejectedField,
  sendWithFallback,
  type FallbackStep,
  type ProviderCall,
  type ProviderOptions,
  type RejectableField,
} from './http.js';
import {
  NullOptionalFilter,
  openAiStrictSchema,
  strippableNullKeys,
  toProviderJsonSchema,
  withSchemaInSystemPrompt,
  type JsonSchema,
} from './json-schema.js';
import { createStructuredStream } from './structured-stream.js';
import { asCount, asRecord, decodeSse } from './wire.js';

interface OpenAiMode {
  readonly responseFormat: 'json_schema' | 'json_object';
  readonly streamUsage: boolean;
  readonly temperature: boolean;
}

/** A server message that rejects the schema itself rather than the strict-schema feature. */
const INVALID_SCHEMA = /invalid schema|schema (?:is )?invalid|invalid_json_schema/i;

const REJECTION_HINTS: readonly (readonly [RejectableField, readonly string[]])[] = [
  ['stream_options', ['stream_options', 'include_usage']],
  ['json_schema', ['json_schema', 'response_format']],
  ['temperature', ['temperature']],
];

export class OpenAICompatibleProvider implements AIProvider {
  readonly adapter = 'openai-compatible' as const;
  readonly #transport: ProviderTransport;
  readonly #options: ProviderOptions;
  readonly #capabilities: CapabilityTable;

  constructor(options: ProviderOptions) {
    this.#options = options;
    this.#capabilities = options.capabilities ?? new CapabilityTable();
    this.#transport = new ProviderTransport(
      options.http,
      options.baseUrl,
      options.getApiKey,
      (key) => ({ authorization: `Bearer ${key}` }),
    );
    registerProviderHttp(this, options.http);
  }

  get origin(): string {
    return this.#transport.origin;
  }

  async listModels(signal: AbortSignal): Promise<readonly ModelInfo[]> {
    const body = await this.#transport.json({
      path: '/models',
      method: 'GET',
      signal,
      deadlineMs: this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      idleTimeoutMs: this.#options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    });
    const data = asRecord(body)?.['data'];
    if (!Array.isArray(data)) throw new ProviderError('protocol', 'Unexpected model list answer');
    const result: ModelInfo[] = [];
    for (const item of data as unknown[]) {
      const id = asRecord(item)?.['id'];
      if (typeof id === 'string' && id !== '') result.push({ id, cloudBacked: false });
    }
    return result;
  }

  streamStructured<T>(request: StructuredRequest<T>): StructuredStream {
    return createStructuredStream(async (emit) => {
      const profile = this.#options.profile;
      const now = this.#options.monotonic ?? defaultMonotonic;
      const known = this.#capabilities.get(profile, request.model);
      const schema = toProviderJsonSchema(request.schema);
      const { response, mode } = await sendWithFallback<OpenAiMode>({
        transport: this.#transport,
        info: { adapter: this.adapter, profileId: profile.id, model: request.model },
        beforeFallbackRetry: this.#options.beforeFallbackRetry,
        mode: {
          responseFormat: known.streamingStrictSchema === false ? 'json_object' : 'json_schema',
          streamUsage: known.streamUsageOption !== false,
          temperature: known.temperature !== false,
        },
        build: (m) => this.#call(request, schema, m),
        fallback: (status, text, m) => fallbackFor(status, text, m),
        learn: (field) => {
          this.#capabilities.record(profile, request.model, learnedFrom(field));
        },
        monotonic: now,
      });

      const evidence = new OverlapEvidence(request.purpose, now);
      const filter =
        mode.responseFormat === 'json_schema'
          ? new NullOptionalFilter(strippableNullKeys(schema))
          : null;
      const out = (text: string): void => {
        if (text === '') return;
        evidence.add(text);
        emit(text);
      };
      let usage: TokenUsage = { inputTokens: null, outputTokens: null, generationNs: null };
      let finish: string | null = null;
      let refused = false;
      let done = false;
      try {
        for await (const event of decodeSse(response.body)) {
          const data = event.data.trim();
          if (data === '[DONE]') {
            done = true;
            break;
          }
          if (data === '') continue;
          const record = asRecord(JSON.parse(data));
          if (record === null) continue;
          const error = record['error'];
          if (error !== undefined && error !== null) throw streamError();
          const choices = record['choices'];
          const first = Array.isArray(choices) ? asRecord(choices[0] as unknown) : null;
          const delta = asRecord(first?.['delta']);
          const refusal = delta?.['refusal'];
          if (typeof refusal === 'string' && refusal !== '') refused = true;
          const content = delta?.['content'];
          if (typeof content === 'string' && content !== '') {
            out(filter === null ? content : filter.push(content));
          }
          const reason = first?.['finish_reason'];
          if (typeof reason === 'string' && reason !== '') finish = reason;
          const reported = asRecord(record['usage']);
          if (reported !== null) {
            usage = {
              inputTokens: asCount(reported['prompt_tokens']),
              outputTokens: asCount(reported['completion_tokens']),
              generationNs: null,
            };
          }
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new ProviderError('protocol', 'Invalid event data from the provider', null, {
            cause: error,
          });
        }
        throw toProviderError(error);
      }
      if (filter !== null) out(filter.end());
      if (refused || finish === 'content_filter') {
        throw new ProviderError('refused', 'The model declined the request');
      }
      if (finish === 'length') {
        throw new ProviderError('incomplete', 'The model stopped at its output token limit');
      }
      if (finish === null && !done) {
        throw new ProviderError('incomplete', 'The stream ended before the model finished');
      }
      const incremental = evidence.incremental();
      if (incremental !== null) {
        this.#capabilities.record(profile, request.model, { incrementalStreaming: incremental });
      }
      return usage;
    });
  }

  #call<T>(request: StructuredRequest<T>, schema: JsonSchema, mode: OpenAiMode): ProviderCall {
    const strict = mode.responseFormat === 'json_schema';
    const messages = (
      strict ? request.messages : withSchemaInSystemPrompt(request.messages, schema)
    ).map((m) => ({ role: m.role, content: m.content }));
    const body: Record<string, unknown> = { model: request.model, messages, stream: true };
    if (mode.temperature) body['temperature'] = request.temperature ?? 0;
    body['response_format'] = strict
      ? {
          type: 'json_schema',
          json_schema: {
            name: request.schemaName,
            strict: true,
            schema: openAiStrictSchema(schema),
          },
        }
      : { type: 'json_object' };
    if (mode.streamUsage) body['stream_options'] = { include_usage: true };
    if (request.maxOutputTokens !== undefined) {
      // OpenAI itself only accepts the newer name on current models; other servers use the old one.
      const field =
        this.#options.profile.kind === 'openai' ? 'max_completion_tokens' : 'max_tokens';
      body[field] = request.maxOutputTokens;
    }
    return {
      path: '/chat/completions',
      method: 'POST',
      headers: { accept: 'text/event-stream' },
      body,
      signal: request.signal,
      deadlineMs: request.deadlineMs,
      idleTimeoutMs: request.idleTimeoutMs,
    };
  }
}

function fallbackFor(
  status: number,
  text: string,
  mode: OpenAiMode,
): FallbackStep<OpenAiMode> | null {
  const field = rejectedField(status, text, REJECTION_HINTS);
  switch (field) {
    case 'json_schema':
      // A rejection of this schema ("Invalid schema for response_format ...") says nothing
      // about the model's support for strict mode: retry without it, but do not remember it.
      return mode.responseFormat === 'json_schema'
        ? {
            field,
            mode: { ...mode, responseFormat: 'json_object' },
            learn: !INVALID_SCHEMA.test(errorMessageOf(text)),
          }
        : null;
    case 'stream_options':
      return mode.streamUsage ? { field, mode: { ...mode, streamUsage: false } } : null;
    case 'temperature':
      return mode.temperature ? { field, mode: { ...mode, temperature: false } } : null;
    default:
      return null;
  }
}

function learnedFrom(field: RejectableField): Parameters<CapabilityTable['record']>[2] {
  switch (field) {
    case 'json_schema':
      return { streamingStrictSchema: false };
    case 'stream_options':
      return { streamUsageOption: false };
    case 'temperature':
      return { temperature: false };
    case 'tool_choice':
    case 'output_config':
      return {};
  }
}
