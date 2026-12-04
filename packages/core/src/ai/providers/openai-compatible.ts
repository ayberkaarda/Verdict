// OpenAICompatibleProvider (SPEC §3.5): any server that implements Chat Completions (OpenAI,
// Gemini's OpenAI-compatible endpoint, Groq, OpenRouter, Mistral, LM Studio, llama.cpp
// `llama-server`, vLLM). Structured output is a strict `json_schema` response format streamed as
// server-sent events with usage requested in the stream. A rejected optional field is retried once
// without it (`json_schema` falls back to `json_object` plus the schema in the system prompt);
// `stream` is never dropped. These servers have no `keep_alive`, so there is no `warmUp`.
import { CapabilityTable } from '../capabilities.js';
import type {
  AIProvider,
  ModelInfo,
  StructuredRequest,
  StructuredStream,
  TokenUsage,
} from '../provider.js';
import { ProviderError, toProviderError } from './errors.js';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DeltaCounter,
  ProviderTransport,
  rejectedField,
  sendWithFallback,
  type FallbackStep,
  type ProviderCall,
  type ProviderOptions,
  type RejectableField,
} from './http.js';
import { toProviderJsonSchema, withSchemaInSystemPrompt, type JsonSchema } from './json-schema.js';
import { createStructuredStream } from './structured-stream.js';
import { asCount, asRecord, decodeSse } from './wire.js';

interface OpenAiMode {
  readonly responseFormat: 'json_schema' | 'json_object';
  readonly streamUsage: boolean;
  readonly temperature: boolean;
}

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
      const known = this.#capabilities.get(profile, request.model);
      const schema = toProviderJsonSchema(request.schema);
      const { response } = await sendWithFallback<OpenAiMode>({
        transport: this.#transport,
        info: { adapter: this.adapter, profileId: profile.id, model: request.model },
        beforeFallbackRetry: this.#options.beforeFallbackRetry,
        mode: {
          responseFormat: known.streamingStrictSchema === false ? 'json_object' : 'json_schema',
          streamUsage: known.streamUsageOption !== false,
          temperature: known.temperature !== false,
        },
        build: (mode) => this.#call(request, schema, mode),
        fallback: (status, text, mode) => fallbackFor(status, text, mode),
        learn: (field) => {
          this.#capabilities.record(profile, request.model, learnedFrom(field));
        },
      });

      const counter = new DeltaCounter();
      let usage: TokenUsage = { inputTokens: null, outputTokens: null, generationNs: null };
      let completed = false;
      try {
        for await (const event of decodeSse(response.body)) {
          const data = event.data.trim();
          if (data === '[DONE]') {
            completed = true;
            break;
          }
          if (data === '') continue;
          const record = asRecord(JSON.parse(data));
          if (record === null) continue;
          const error = record['error'];
          if (error !== undefined && error !== null) {
            const message = asRecord(error)?.['message'];
            throw new ProviderError(
              'stream_error',
              typeof message === 'string' ? message : 'The provider reported an error mid-stream',
            );
          }
          const choices = record['choices'];
          const first = Array.isArray(choices) ? asRecord(choices[0] as unknown) : null;
          const content = asRecord(first?.['delta'])?.['content'];
          if (typeof content === 'string' && content !== '') {
            counter.add(content);
            emit(content);
          }
          const finish = first?.['finish_reason'];
          if (typeof finish === 'string' && finish !== '') completed = true;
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
      if (!completed) {
        throw new ProviderError('incomplete', 'The stream ended before the model finished');
      }
      const incremental = counter.incremental();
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
      ? { type: 'json_schema', json_schema: { name: request.schemaName, strict: true, schema } }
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
      return mode.responseFormat === 'json_schema'
        ? { field, mode: { ...mode, responseFormat: 'json_object' } }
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
