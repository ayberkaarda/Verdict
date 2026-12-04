// OllamaProvider (SPEC §3.5): Ollama's native API. Structured output uses `/api/chat` with the
// schema as `format`, streamed as NDJSON; models come from `/api/tags`; warm-up loads the model
// with `keep_alive` and no completion. Throughput counters come from `eval_count` and
// `eval_duration` (nanoseconds). Ollama's cloud service does not support structured outputs, so a
// cloud-backed model gets no `format`: the schema goes into the system prompt and the caller
// validates the answer with Zod. A `done_reason` of `length` is an incomplete answer.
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
  httpStatusError,
  registerProviderHttp,
  type ProviderOptions,
} from './http.js';
import { toProviderJsonSchema, withSchemaInSystemPrompt } from './json-schema.js';
import { createStructuredStream } from './structured-stream.js';
import { asCount, asRecord, decodeNdjson } from './wire.js';

export interface OllamaProviderOptions extends ProviderOptions {
  /** `keep_alive` sent with every request. Default `10m`. */
  readonly keepAlive?: string | number;
  /** Total deadline of the warm-up request (model loading can be slow). Default 120 s. */
  readonly warmUpDeadlineMs?: number;
  /**
   * Whether a model runs on Ollama's cloud service, beyond what its name and this adapter's own
   * listing say (the provider gate passes its persisted classification here).
   */
  readonly isCloudBacked?: (model: string) => boolean;
}

export const DEFAULT_OLLAMA_KEEP_ALIVE = '10m';
const DEFAULT_WARM_UP_DEADLINE_MS = 120_000;

/** Ollama marks cloud-backed models with a `-cloud` tag suffix, or reports a remote host. */
export function isOllamaCloudModel(
  name: string,
  entry?: Readonly<Record<string, unknown>>,
): boolean {
  if (/[-:]cloud$/i.test(name.trim())) return true;
  const remote = entry?.['remote_host'] ?? entry?.['remote_model'];
  return typeof remote === 'string' && remote !== '';
}

export class OllamaProvider implements AIProvider {
  readonly adapter = 'ollama' as const;
  readonly #transport: ProviderTransport;
  readonly #options: OllamaProviderOptions;
  readonly #capabilities: CapabilityTable;
  readonly #cloudModels = new Set<string>();

  constructor(options: OllamaProviderOptions) {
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

  get #keepAlive(): string | number {
    return this.#options.keepAlive ?? DEFAULT_OLLAMA_KEEP_ALIVE;
  }

  async listModels(signal: AbortSignal): Promise<readonly ModelInfo[]> {
    const body = await this.#transport.json({
      path: '/api/tags',
      method: 'GET',
      signal,
      deadlineMs: this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      idleTimeoutMs: this.#options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    });
    const models = asRecord(body)?.['models'];
    if (!Array.isArray(models)) throw new ProviderError('protocol', 'Unexpected /api/tags answer');
    const result: ModelInfo[] = [];
    for (const item of models as unknown[]) {
      const entry = asRecord(item);
      const name = entry?.['name'] ?? entry?.['model'];
      if (entry === null || typeof name !== 'string' || name === '') continue;
      const cloudBacked = isOllamaCloudModel(name, entry);
      if (cloudBacked) this.#cloudModels.add(name);
      else this.#cloudModels.delete(name);
      result.push({ id: name, cloudBacked });
    }
    return result;
  }

  /** Loads the model with `keep_alive` and no completion (an empty `messages` list). */
  async warmUp(model: string, signal: AbortSignal): Promise<void> {
    const body = await this.#transport.json({
      path: '/api/chat',
      method: 'POST',
      body: { model, messages: [], stream: false, keep_alive: this.#keepAlive },
      signal,
      deadlineMs: this.#options.warmUpDeadlineMs ?? DEFAULT_WARM_UP_DEADLINE_MS,
      idleTimeoutMs: this.#options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    });
    const error = asRecord(body)?.['error'];
    if (typeof error === 'string') throw streamError();
  }

  #isCloudBacked(model: string): boolean {
    return (
      isOllamaCloudModel(model) ||
      this.#cloudModels.has(model) ||
      this.#options.isCloudBacked?.(model) === true
    );
  }

  streamStructured<T>(request: StructuredRequest<T>): StructuredStream {
    return createStructuredStream(async (emit) => {
      const options: Record<string, number> = { temperature: request.temperature ?? 0 };
      if (request.maxOutputTokens !== undefined) options['num_predict'] = request.maxOutputTokens;
      const schema = toProviderJsonSchema(request.schema);
      const cloud = this.#isCloudBacked(request.model);
      const messages = cloud
        ? withSchemaInSystemPrompt(request.messages, schema)
        : request.messages;
      const result = await this.#transport.send({
        path: '/api/chat',
        method: 'POST',
        body: {
          model: request.model,
          messages: messages.map((m) => ({ role: m.role, content: m.content })),
          stream: true,
          ...(cloud ? {} : { format: schema }),
          options,
          keep_alive: this.#keepAlive,
        },
        signal: request.signal,
        deadlineMs: request.deadlineMs,
        idleTimeoutMs: request.idleTimeoutMs,
      });
      if (!result.ok) throw httpStatusError(result.status, result.text);

      const evidence = new OverlapEvidence(
        request.purpose,
        this.#options.monotonic ?? defaultMonotonic,
      );
      let usage: TokenUsage | null = null;
      let doneReason: unknown = null;
      try {
        for await (const line of decodeNdjson(result.response.body)) {
          const record = asRecord(line);
          if (record === null) continue;
          if (typeof record['error'] === 'string') throw streamError();
          const content = asRecord(record['message'])?.['content'];
          if (typeof content === 'string' && content !== '') {
            evidence.add(content);
            emit(content);
          }
          if (record['done'] === true) {
            const duration = asCount(record['eval_duration']);
            doneReason = record['done_reason'];
            usage = {
              inputTokens: asCount(record['prompt_eval_count']),
              outputTokens: asCount(record['eval_count']),
              generationNs: duration !== null && duration > 0 ? duration : null,
            };
          }
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new ProviderError('protocol', 'Invalid NDJSON from the provider', null, {
            cause: error,
          });
        }
        throw toProviderError(error);
      }
      if (usage === null) {
        throw new ProviderError('incomplete', 'The stream ended before the final message');
      }
      if (doneReason === 'length') {
        throw new ProviderError('incomplete', 'The model stopped at its output token limit');
      }
      const incremental = evidence.incremental();
      if (incremental !== null) {
        this.#capabilities.record(this.#options.profile, request.model, {
          incrementalStreaming: incremental,
        });
      }
      return usage;
    });
  }
}
