// AnthropicProvider (SPEC §3.5): Anthropic's native Messages API. Structured output is a forced
// tool call whose `input_schema` is generated from the Zod schema, with fine-grained tool streaming
// (`eager_input_streaming` on the tool), so `input_json_delta` fragments arrive as they are
// generated and feed the incremental parser like a streamed text answer. Models that reject a
// forced `tool_choice`, or whose tool input does not stream incrementally while they support the
// native JSON-schema output, use `output_config.format` instead. Usage comes from `message_start`
// and the final `message_delta`. The key goes only into the `x-api-key` header. The native output
// format carries the Anthropic-compatible wire schema (no numeric or length bounds); a stop at
// `max_tokens` or the context window is incomplete, and a refusal fails the stream.
import { CapabilityTable, type ModelCapabilities } from '../capabilities.js';
import type { AIProvider, ModelInfo, StructuredRequest, StructuredStream } from '../provider.js';
import { ProviderError, streamError, toProviderError } from './errors.js';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  OverlapEvidence,
  ProviderTransport,
  defaultMonotonic,
  registerProviderHttp,
  rejectedField,
  sendWithFallback,
  type FallbackStep,
  type ProviderCall,
  type ProviderOptions,
  type RejectableField,
} from './http.js';
import { anthropicOutputSchema, toProviderJsonSchema, type JsonSchema } from './json-schema.js';
import { createStructuredStream } from './structured-stream.js';
import { asCount, asRecord, decodeSse } from './wire.js';

export const ANTHROPIC_VERSION = '2023-06-01';

/** Description of the forced tool that carries the structured output. */
export const STRUCTURED_TOOL_DESCRIPTION =
  'Return the complete answer as this tool call. Its input is the whole result.';

export interface AnthropicProviderOptions extends ProviderOptions {
  /** `max_tokens` when the request names no output budget. Default 16000. */
  readonly defaultMaxOutputTokens?: number;
  /** Page size for `GET /v1/models`. Default 100. */
  readonly modelPageSize?: number;
}

const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;
const MAX_MODEL_PAGES = 100;

interface AnthropicMode {
  readonly output: 'tool' | 'json';
  readonly temperature: boolean;
}

const REJECTION_HINTS: readonly (readonly [RejectableField, readonly string[]])[] = [
  ['tool_choice', ['tool_choice']],
  ['output_config', ['output_config', 'output_format']],
  ['temperature', ['temperature']],
];

/** The output mode a model starts in, from what the capability table knows. */
function initialMode(capabilities: ModelCapabilities): AnthropicMode {
  const useJson =
    capabilities.forcedToolChoice === false ||
    (capabilities.toolInputStreaming === false && capabilities.nativeJsonOutput !== false);
  return { output: useJson ? 'json' : 'tool', temperature: capabilities.temperature !== false };
}

export class AnthropicProvider implements AIProvider {
  readonly adapter = 'anthropic' as const;
  readonly #transport: ProviderTransport;
  readonly #options: AnthropicProviderOptions;
  readonly #capabilities: CapabilityTable;

  constructor(options: AnthropicProviderOptions) {
    this.#options = options;
    this.#capabilities = options.capabilities ?? new CapabilityTable();
    this.#transport = new ProviderTransport(
      options.http,
      options.baseUrl,
      options.getApiKey,
      (key) => ({ 'x-api-key': key }),
    );
    registerProviderHttp(this, options.http);
  }

  get origin(): string {
    return this.#transport.origin;
  }

  /** `GET /v1/models`, following `has_more` / `last_id` pagination. */
  async listModels(signal: AbortSignal): Promise<readonly ModelInfo[]> {
    const limit = this.#options.modelPageSize ?? 100;
    const result: ModelInfo[] = [];
    let afterId: string | null = null;
    for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
      const query = new URLSearchParams({ limit: String(limit) });
      if (afterId !== null) query.set('after_id', afterId);
      const body = await this.#transport.json({
        path: `/v1/models?${query.toString()}`,
        method: 'GET',
        headers: { 'anthropic-version': ANTHROPIC_VERSION },
        signal,
        deadlineMs: this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        idleTimeoutMs: this.#options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      });
      const record = asRecord(body);
      const data = record?.['data'];
      if (record === null || !Array.isArray(data)) {
        throw new ProviderError('protocol', 'Unexpected /v1/models answer');
      }
      for (const item of data as unknown[]) {
        const id = asRecord(item)?.['id'];
        if (typeof id === 'string' && id !== '') result.push({ id, cloudBacked: false });
      }
      const lastId = record['last_id'];
      if (record['has_more'] !== true || typeof lastId !== 'string' || lastId === afterId) {
        return result;
      }
      afterId = lastId;
    }
    return result;
  }

  streamStructured<T>(request: StructuredRequest<T>): StructuredStream {
    return createStructuredStream(async (emit) => {
      const profile = this.#options.profile;
      const now = this.#options.monotonic ?? defaultMonotonic;
      const known = this.#capabilities.get(profile, request.model);
      const schema = toProviderJsonSchema(request.schema);
      const { response, mode } = await sendWithFallback<AnthropicMode>({
        transport: this.#transport,
        info: { adapter: this.adapter, profileId: profile.id, model: request.model },
        beforeFallbackRetry: this.#options.beforeFallbackRetry,
        mode: initialMode(known),
        build: (m) => this.#call(request, schema, m),
        fallback: (status, text, m) => fallbackFor(status, text, m, known),
        learn: (field) => {
          this.#capabilities.record(profile, request.model, learnedFrom(field));
        },
        monotonic: now,
      });

      const evidence = new OverlapEvidence(request.purpose, now);
      const blocks = new Map<number, 'output' | 'other'>();
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;
      let stopReason: string | null = null;
      let completed = false;
      try {
        for await (const event of decodeSse(response.body)) {
          if (event.data.trim() === '') continue;
          const record = asRecord(JSON.parse(event.data));
          if (record === null) continue;
          switch (record['type']) {
            case 'message_start': {
              const usage = asRecord(asRecord(record['message'])?.['usage']);
              inputTokens = asCount(usage?.['input_tokens']) ?? inputTokens;
              outputTokens = asCount(usage?.['output_tokens']) ?? outputTokens;
              break;
            }
            case 'content_block_start': {
              const index = asCount(record['index']);
              const block = asRecord(record['content_block']);
              if (index === null || block === null) break;
              const isOutput =
                mode.output === 'tool'
                  ? block['type'] === 'tool_use' && block['name'] === request.schemaName
                  : block['type'] === 'text';
              blocks.set(index, isOutput ? 'output' : 'other');
              break;
            }
            case 'content_block_delta': {
              const index = asCount(record['index']);
              const delta = asRecord(record['delta']);
              if (index === null || delta === null || blocks.get(index) !== 'output') break;
              const text =
                delta['type'] === 'input_json_delta'
                  ? delta['partial_json']
                  : delta['type'] === 'text_delta'
                    ? delta['text']
                    : undefined;
              if (typeof text === 'string' && text !== '') {
                evidence.add(text);
                emit(text);
              }
              break;
            }
            case 'message_delta': {
              const usage = asRecord(record['usage']);
              outputTokens = asCount(usage?.['output_tokens']) ?? outputTokens;
              inputTokens = asCount(usage?.['input_tokens']) ?? inputTokens;
              const reason = asRecord(record['delta'])?.['stop_reason'];
              if (typeof reason === 'string') stopReason = reason;
              break;
            }
            case 'message_stop':
              completed = true;
              break;
            case 'error':
              throw streamError();
            default:
              break;
          }
          if (completed) break;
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
        throw new ProviderError('incomplete', 'The stream ended before message_stop');
      }
      if (stopReason === 'refusal') {
        throw new ProviderError('refused', 'The model declined the request');
      }
      if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded') {
        throw new ProviderError('incomplete', 'The model stopped at its output token limit');
      }
      const incremental = evidence.incremental();
      if (incremental !== null) {
        this.#capabilities.record(profile, request.model, {
          incrementalStreaming: incremental,
          ...(mode.output === 'tool' ? { toolInputStreaming: incremental } : {}),
        });
      }
      return { inputTokens, outputTokens, generationNs: null };
    });
  }

  #call<T>(request: StructuredRequest<T>, schema: JsonSchema, mode: AnthropicMode): ProviderCall {
    const system = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const messages = request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role, content: m.content }));
    const body: Record<string, unknown> = { model: request.model };
    if (system !== '') body['system'] = system;
    body['messages'] = messages;
    body['max_tokens'] =
      request.maxOutputTokens ?? this.#options.defaultMaxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    body['stream'] = true;
    if (mode.temperature) body['temperature'] = request.temperature ?? 0;
    if (mode.output === 'tool') {
      body['tools'] = [
        {
          name: request.schemaName,
          description: STRUCTURED_TOOL_DESCRIPTION,
          input_schema: schema,
          eager_input_streaming: true,
        },
      ];
      body['tool_choice'] = { type: 'tool', name: request.schemaName };
    } else {
      body['output_config'] = {
        format: { type: 'json_schema', schema: anthropicOutputSchema(schema) },
      };
    }
    return {
      path: '/v1/messages',
      method: 'POST',
      headers: { accept: 'text/event-stream', 'anthropic-version': ANTHROPIC_VERSION },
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
  mode: AnthropicMode,
  known: ModelCapabilities,
): FallbackStep<AnthropicMode> | null {
  const field = rejectedField(status, text, REJECTION_HINTS);
  switch (field) {
    case 'tool_choice':
      return mode.output === 'tool' && known.nativeJsonOutput !== false
        ? { field, mode: { ...mode, output: 'json' } }
        : null;
    case 'output_config':
      return mode.output === 'json' && known.forcedToolChoice !== false
        ? { field, mode: { ...mode, output: 'tool' } }
        : null;
    case 'temperature':
      return mode.temperature ? { field, mode: { ...mode, temperature: false } } : null;
    default:
      return null;
  }
}

function learnedFrom(field: RejectableField): Parameters<CapabilityTable['record']>[2] {
  switch (field) {
    case 'tool_choice':
      return { forcedToolChoice: false };
    case 'output_config':
      return { nativeJsonOutput: false };
    case 'temperature':
      return { temperature: false };
    case 'json_schema':
    case 'stream_options':
      return {};
  }
}
