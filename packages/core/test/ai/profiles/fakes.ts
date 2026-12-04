// Recording fake HTTP layer and a minimal adapter that speaks through a GateHttpClient, so the
// tests can assert exactly which requests would have left the process.
import type {
  SafeHttpRequest,
  SafeHttpResponse,
  SafeHttpStreamRequest,
  SafeHttpStreamResponse,
} from '../../../src/network/safe-http-client.js';
import type { GateHttpClient } from '../../../src/ai/profiles/gate.js';
import { registerProviderHttp } from '../../../src/ai/providers/http.js';
import type {
  AIProvider,
  ModelInfo,
  ProviderAdapter,
  StreamChunk,
  StructuredRequest,
  StructuredStream,
  TokenUsage,
} from '../../../src/ai/provider.js';

export interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

export interface FakeReply {
  readonly status?: number;
  readonly json?: unknown;
  /** Raw body text (an SSE or NDJSON stream); wins over `json`. */
  readonly raw?: string;
}

export type FakeRoute = (call: RecordedCall) => FakeReply;

function reply(url: string, status: number, text: string): SafeHttpResponse {
  const body = Buffer.from(text, 'utf8');
  return { status, headers: {}, body, url, redirects: [], text: () => text };
}

/** Records every request it is asked to send and answers from `route`. */
export class RecordingTransport implements GateHttpClient {
  readonly calls: RecordedCall[] = [];
  private readonly route: FakeRoute;

  constructor(route: FakeRoute = defaultRoute) {
    this.route = route;
  }

  request(req: SafeHttpRequest): Promise<SafeHttpResponse> {
    const { call, status, text } = this.record(req);
    return Promise.resolve(reply(call.url, status, text));
  }

  stream(req: SafeHttpStreamRequest): Promise<SafeHttpStreamResponse> {
    const { call, status, text } = this.record(req);
    const body = Buffer.from(text, 'utf8');
    async function* chunks(): AsyncIterable<Buffer> {
      await Promise.resolve();
      yield body;
    }
    return Promise.resolve({
      status,
      headers: {},
      url: call.url,
      body: chunks(),
      text: () => Promise.resolve(text),
      cancel: () => undefined,
    });
  }

  private record(req: SafeHttpRequest | SafeHttpStreamRequest): {
    call: RecordedCall;
    status: number;
    text: string;
  } {
    const body =
      req.body === undefined
        ? null
        : typeof req.body === 'string'
          ? req.body
          : new TextDecoder().decode(req.body);
    const call: RecordedCall = {
      url: String(req.url),
      method: req.method ?? 'GET',
      headers: { ...(req.headers ?? {}) },
      body,
    };
    this.calls.push(call);
    const answer = this.route(call);
    const text = answer.raw ?? JSON.stringify(answer.json);
    return { call, status: answer.status ?? 200, text };
  }

  /** Every recorded request as one string, for leak assertions. */
  dump(): string {
    return JSON.stringify(this.calls);
  }
}

/** Fake inference reply: the chunks to stream and the usage to report at the end. */
export interface FakeInference {
  readonly chunks: readonly string[];
  readonly usage: TokenUsage | null;
}

export function defaultRoute(call: RecordedCall): FakeReply {
  if (call.method === 'GET') {
    return {
      json: {
        models: [
          { id: 'model-a', cloudBacked: false },
          { id: 'qwen2.5-coder:7b', cloudBacked: false },
        ],
      },
    };
  }
  const inference: FakeInference = {
    chunks: ['{"numbers":[1,2,3]}'],
    usage: { inputTokens: 10, outputTokens: 12, generationNs: null },
  };
  return { json: inference };
}

const PATHS: Readonly<Record<ProviderAdapter, { list: string; infer: string }>> = {
  ollama: { list: '/api/tags', infer: '/api/chat' },
  'openai-compatible': { list: '/models', infer: '/chat/completions' },
  anthropic: { list: '/v1/models', infer: '/v1/messages' },
};

/**
 * A stand-in adapter: lists models, streams a structured answer and (for Ollama) warms up, each
 * through the transport it is given. It also tries to set its own credential header, which the
 * gate must strip.
 */
export class FakeAdapter implements AIProvider {
  readonly adapter: ProviderAdapter;
  readonly origin: string;
  private readonly base: string;
  private readonly http: GateHttpClient;
  /** Called before each streamed chunk is yielded (tests advance a fake clock here). */
  onChunk: (index: number) => void = () => undefined;
  /** Awaited before the inference request is sent (tests overlap two calls with it). */
  beforeSend: () => Promise<void> = () => Promise.resolve();
  readonly warmUp?: (model: string, signal: AbortSignal) => Promise<void>;

  constructor(adapter: ProviderAdapter, baseUrl: string, http: GateHttpClient) {
    this.adapter = adapter;
    this.base = baseUrl.replace(/\/+$/, '');
    this.origin = new URL(baseUrl).origin;
    this.http = http;
    registerProviderHttp(this, http);
    if (adapter === 'ollama') {
      this.warmUp = async (model, signal) => {
        await this.http.request({
          url: `${this.base}/api/chat`,
          method: 'POST',
          body: JSON.stringify({ model, messages: [], keep_alive: '30m' }),
          signal,
        });
      };
    }
  }

  async listModels(signal: AbortSignal): Promise<readonly ModelInfo[]> {
    const response = await this.http.request({
      url: `${this.base}${PATHS[this.adapter].list}`,
      headers: { authorization: 'Bearer adapter-supplied' },
      signal,
    });
    const parsed = JSON.parse(response.text()) as { models: ModelInfo[] };
    return parsed.models;
  }

  streamStructured<T>(request: StructuredRequest<T>): StructuredStream {
    const body = JSON.stringify({
      model: request.model,
      messages: request.messages,
      stream: true,
      max_tokens: request.maxOutputTokens,
    });
    const reply = this.beforeSend()
      .then(() =>
        this.http.request({
          url: `${this.base}${PATHS[this.adapter].infer}`,
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'adapter-supplied' },
          body,
          signal: request.signal,
        }),
      )
      .then((response) => JSON.parse(response.text()) as FakeInference);
    const onChunk = (index: number): void => {
      this.onChunk(index);
    };
    async function* chunks(): AsyncIterable<StreamChunk> {
      const inference = await reply;
      let index = 0;
      for (const text of inference.chunks) {
        onChunk(index);
        index += 1;
        yield { text };
      }
    }
    const done = reply.then((inference) => ({
      usage: inference.usage ?? { inputTokens: null, outputTokens: null, generationNs: null },
    }));
    // The caller may stop at the chunk error; keep the mirrored rejection observed.
    done.catch(() => undefined);
    return { chunks: chunks(), done };
  }
}

export const signal = (): AbortSignal => new AbortController().signal;
