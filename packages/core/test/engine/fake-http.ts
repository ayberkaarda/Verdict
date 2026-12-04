// A recording stand-in for the provider HTTP client: it answers like the real servers (OpenAI
// `/models` + SSE completions, Anthropic `/v1/models`, Ollama `/api/tags`) and records every
// request that would have left the process, so tests can assert exactly what was sent where.
import type { GateHttpClient, ProviderEndpoint } from '../../src/ai/profiles/index.js';
import type {
  SafeHttpRequest,
  SafeHttpResponse,
  SafeHttpStreamRequest,
  SafeHttpStreamResponse,
} from '../../src/network/safe-http-client.js';

export interface RecordedRequest {
  readonly url: string;
  readonly origin: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

export interface FakeAnswer {
  readonly status?: number;
  readonly text: string;
}

export type FakeHandler = (request: RecordedRequest) => FakeAnswer | undefined;

const CALIBRATION_TEXT = JSON.stringify({ numbers: Array.from({ length: 40 }, (_, i) => i + 1) });

function sse(events: readonly unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
}

/** What the real servers answer, per path. */
export function realisticAnswer(request: RecordedRequest): FakeAnswer {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path.endsWith('/api/tags')) {
    return {
      text: JSON.stringify({
        models: [{ name: 'qwen2.5-coder:7b' }, { name: 'gpt-oss:120b-cloud' }],
      }),
    };
  }
  if (request.method === 'GET' && path.endsWith('/models')) {
    return {
      text: JSON.stringify({
        data: [{ id: 'gpt-4.1' }, { id: 'claude-sonnet-4-5' }],
        has_more: false,
      }),
    };
  }
  if (request.method === 'POST' && path.endsWith('/chat/completions')) {
    const half = Math.floor(CALIBRATION_TEXT.length / 2);
    return {
      text: sse([
        { choices: [{ delta: { content: CALIBRATION_TEXT.slice(0, half) } }] },
        { choices: [{ delta: { content: CALIBRATION_TEXT.slice(half) }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 30, completion_tokens: 120 } },
      ]),
    };
  }
  return { status: 404, text: JSON.stringify({ error: { message: 'not found' } }) };
}

/** One recording client shared by every endpoint, so a test sees all traffic in order. */
export class RecordingHttp {
  readonly requests: RecordedRequest[] = [];
  /** Endpoints a client was created for. */
  readonly endpoints: string[] = [];
  handler: FakeHandler = () => undefined;

  /** The `transport` factory for the engine options. */
  readonly factory = (endpoint: ProviderEndpoint): GateHttpClient => {
    this.endpoints.push(endpoint.origin);
    return {
      request: (req) => Promise.resolve(this.#buffered(req)),
      stream: (req) => Promise.resolve(this.#streamed(req)),
    };
  };

  /** Every recorded request as one string, for leak assertions. */
  dump(): string {
    return JSON.stringify(this.requests);
  }

  #answer(req: SafeHttpRequest | SafeHttpStreamRequest): { url: string; answer: FakeAnswer } {
    const url = String(req.url);
    const body =
      req.body === undefined
        ? null
        : typeof req.body === 'string'
          ? req.body
          : new TextDecoder().decode(req.body);
    const recorded: RecordedRequest = {
      url,
      origin: new URL(url).origin,
      method: req.method ?? 'GET',
      headers: { ...(req.headers ?? {}) },
      body,
    };
    this.requests.push(recorded);
    return { url, answer: this.handler(recorded) ?? realisticAnswer(recorded) };
  }

  #buffered(req: SafeHttpRequest): SafeHttpResponse {
    const { url, answer } = this.#answer(req);
    const body = Buffer.from(answer.text, 'utf8');
    return {
      status: answer.status ?? 200,
      headers: {},
      body,
      url,
      redirects: [],
      text: () => answer.text,
    };
  }

  #streamed(req: SafeHttpStreamRequest): SafeHttpStreamResponse {
    const { url, answer } = this.#answer(req);
    const bytes = Buffer.from(answer.text, 'utf8');
    let consumed = false;
    async function* chunks(): AsyncIterable<Buffer> {
      await Promise.resolve();
      consumed = true;
      yield bytes;
    }
    return {
      status: answer.status ?? 200,
      headers: {},
      url,
      body: chunks(),
      text: () => Promise.resolve(consumed ? '' : answer.text),
      cancel: () => undefined,
    };
  }
}
