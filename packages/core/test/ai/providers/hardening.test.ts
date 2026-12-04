import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CapabilityTable } from '../../../src/ai/capabilities.js';
import {
  OllamaProvider,
  OpenAICompatibleProvider,
  schemaInstruction,
  type ProviderHttpClient,
} from '../../../src/ai/providers/index.js';
import type { SafeHttpClient } from '../../../src/network/safe-http-client.js';
import {
  BATCH_JSON_SCHEMA,
  HARNESSES,
  MESSAGES,
  SEEDED_KEY,
  THREE_ELEMENTS,
  boundKey,
  consume,
  generateRequest,
  type ProviderHarness,
} from './harnesses.js';
import {
  fixture,
  framesOf,
  json,
  loopbackClient,
  replay,
  startMockServer,
  type MockServer,
} from './mock-server.js';

let server: MockServer;
let http: SafeHttpClient;

beforeEach(async () => {
  server = await startMockServer();
  http = loopbackClient(server.origin);
});

afterEach(async () => {
  await http.close();
  await server.close();
});

const ECHO = `{"error":{"message":"Incorrect API key provided: ${SEEDED_KEY}. Prompt was: ${MESSAGES[1]?.content ?? ''}","type":"invalid_request_error"}}`;

function streamErrorFrames(harness: ProviderHarness): string[] {
  const head = framesOf(fixture(harness.streamFixture)).slice(0, 3);
  switch (harness.name) {
    case 'OllamaProvider':
      return [...head, `{"error":"upstream said ${SEEDED_KEY}"}\n`];
    case 'AnthropicProvider':
      return [
        ...head,
        `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"echo ${SEEDED_KEY}"}}\n\n`,
      ];
    default:
      return [
        ...head,
        `data: {"error":{"message":"echo ${SEEDED_KEY}","type":"server_error"}}\n\n`,
      ];
  }
}

describe.each(HARNESSES)('$name error text (finding 3)', (harness) => {
  it('keeps an echoed key out of HTTP status errors', async () => {
    server.route(harness.streamRoute, json(ECHO, 401));
    server.route(harness.modelsRoute, json(ECHO, 401));
    const provider = harness.build({
      http,
      origin: server.origin,
      getApiKey: boundKey(server.origin, SEEDED_KEY),
    });
    const consumed = await consume(provider.streamStructured(generateRequest(harness.model)));
    expect(consumed.error).toMatchObject({ code: 'http_status', status: 401 });
    expect(String(consumed.error)).not.toContain(SEEDED_KEY);
    expect(String(consumed.error)).not.toContain('Routes:');
    const listing = await provider
      .listModels(new AbortController().signal)
      .catch((e: unknown) => e);
    expect(listing).toMatchObject({ code: 'http_status', status: 401 });
    expect(String(listing)).not.toContain(SEEDED_KEY);
  });

  it('keeps an echoed key out of in-stream errors', async () => {
    server.route(
      harness.streamRoute,
      replay({ contentType: harness.contentType, frames: streamErrorFrames(harness) }),
    );
    const provider = harness.build({ http, origin: server.origin });
    const consumed = await consume(provider.streamStructured(generateRequest(harness.model)));
    expect(consumed.error).toMatchObject({ code: 'stream_error' });
    expect(String(consumed.error)).not.toContain(SEEDED_KEY);
  });
});

describe('one deadline per logical request (finding 10)', () => {
  function clocked(step: number) {
    let clock = 0;
    const deadlines: number[] = [];
    const timed: ProviderHttpClient = {
      stream: async (req) => {
        deadlines.push(req.deadlineMs);
        const response = await http.stream(req);
        clock += step;
        return response;
      },
    };
    const provider = new OpenAICompatibleProvider({
      http: timed,
      baseUrl: `${server.origin}/v1`,
      profile: { id: 'custom', kind: 'custom' },
      monotonic: () => clock,
    });
    return { provider, deadlines };
  }

  it('gives a fallback retry only the time left', async () => {
    server.route('POST /v1/chat/completions', [
      json(fixture('openai/error-json-schema.json'), 400),
      replay({ contentType: 'text/event-stream', frames: framesOf(fixture('openai/chat.sse')) }),
    ]);
    const { provider, deadlines } = clocked(600);
    const consumed = await consume(
      provider.streamStructured(generateRequest('m', { deadlineMs: 1000 })),
    );
    expect(consumed.error).toBeNull();
    expect(deadlines).toEqual([1000, 400]);
  });

  it('sends no retry once the deadline has passed', async () => {
    server.route('POST /v1/chat/completions', [
      json(fixture('openai/error-json-schema.json'), 400),
      replay({ contentType: 'text/event-stream', frames: framesOf(fixture('openai/chat.sse')) }),
    ]);
    const { provider, deadlines } = clocked(1200);
    const consumed = await consume(
      provider.streamStructured(generateRequest('m', { deadlineMs: 1000 })),
    );
    expect(consumed.error).toMatchObject({ code: 'timeout' });
    expect(deadlines).toEqual([1000]);
    expect(server.requests).toHaveLength(1);
  });
});

describe('termination reasons (finding 14)', () => {
  const openai = () =>
    new OpenAICompatibleProvider({
      http,
      baseUrl: `${server.origin}/v1`,
      profile: { id: 'custom', kind: 'custom' },
    });

  const routeRaw = (route: string, contentType: string, raw: string) => {
    server.route(route, replay({ contentType, frames: framesOf(raw) }));
  };

  it('treats OpenAI finish_reason length as incomplete and keeps the elements', async () => {
    routeRaw(
      'POST /v1/chat/completions',
      'text/event-stream',
      fixture('openai/chat.sse').replace('"finish_reason":"stop"', '"finish_reason":"length"'),
    );
    const consumed = await consume(openai().streamStructured(generateRequest('m')));
    expect(consumed.elements).toEqual(THREE_ELEMENTS);
    expect(consumed.error).toMatchObject({ code: 'incomplete' });
  });

  it('treats OpenAI content_filter as refused', async () => {
    routeRaw(
      'POST /v1/chat/completions',
      'text/event-stream',
      fixture('openai/chat.sse').replace(
        '"finish_reason":"stop"',
        '"finish_reason":"content_filter"',
      ),
    );
    const consumed = await consume(openai().streamStructured(generateRequest('m')));
    expect(consumed.error).toMatchObject({ code: 'refused' });
    expect(consumed.error).toMatchObject({ recoverable: false });
  });

  it('treats an OpenAI refusal delta as refused', async () => {
    const frames = framesOf(fixture('openai/chat.sse'));
    frames.splice(
      1,
      0,
      'data: {"choices":[{"index":0,"delta":{"refusal":"I cannot help with that."},"finish_reason":null}]}\n\n',
    );
    server.route('POST /v1/chat/completions', replay({ contentType: 'text/event-stream', frames }));
    const consumed = await consume(openai().streamStructured(generateRequest('m')));
    expect(consumed.error).toMatchObject({ code: 'refused' });
  });

  it('treats Anthropic stop_reason max_tokens as incomplete', async () => {
    const harness = HARNESSES.find((h) => h.name === 'AnthropicProvider');
    if (harness === undefined) throw new Error('harness');
    routeRaw(
      'POST /v1/messages',
      'text/event-stream',
      fixture('anthropic/messages-tool.sse').replace(
        '"stop_reason":"tool_use"',
        '"stop_reason":"max_tokens"',
      ),
    );
    const provider = harness.build({ http, origin: server.origin });
    const consumed = await consume(provider.streamStructured(generateRequest(harness.model)));
    expect(consumed.elements).toEqual(THREE_ELEMENTS);
    expect(consumed.error).toMatchObject({ code: 'incomplete' });
  });

  it('treats Ollama done_reason length as incomplete', async () => {
    routeRaw(
      'POST /api/chat',
      'application/x-ndjson',
      fixture('ollama/chat.ndjson').replace('"done_reason":"stop"', '"done_reason":"length"'),
    );
    const provider = new OllamaProvider({
      http,
      baseUrl: server.origin,
      profile: { id: 'ollama', kind: 'ollama' },
    });
    const consumed = await consume(provider.streamStructured(generateRequest('qwen2.5-coder:7b')));
    expect(consumed.error).toMatchObject({ code: 'incomplete' });
  });
});

describe('overlap evidence (finding 15)', () => {
  const PROFILE = { id: 'custom', kind: 'custom' } as const;
  const build = (capabilities: CapabilityTable) =>
    new OpenAICompatibleProvider({
      http,
      baseUrl: `${server.origin}/v1`,
      profile: PROFILE,
      capabilities,
    });
  const frames = () => framesOf(fixture('openai/chat.sse'));

  it('does not learn incremental streaming from deltas that arrive all at once', async () => {
    server.route(
      'POST /v1/chat/completions',
      replay({ contentType: 'text/event-stream', frames: [frames().join('')] }),
    );
    const capabilities = new CapabilityTable();
    await consume(build(capabilities).streamStructured(generateRequest('m')));
    expect(capabilities.get(PROFILE, 'm').incrementalStreaming).not.toBe(true);
  });

  it('learns it when the first element arrives well before the rest of the batch', async () => {
    server.route(
      'POST /v1/chat/completions',
      replay({ contentType: 'text/event-stream', frames: frames(), frameDelayMs: 30 }),
    );
    const capabilities = new CapabilityTable();
    await consume(build(capabilities).streamStructured(generateRequest('m')));
    expect(capabilities.get(PROFILE, 'm').incrementalStreaming).toBe(true);
  });

  it('does not learn it from a calibration call', async () => {
    server.route(
      'POST /v1/chat/completions',
      replay({ contentType: 'text/event-stream', frames: frames(), frameDelayMs: 30 }),
    );
    const capabilities = new CapabilityTable();
    await consume(
      build(capabilities).streamStructured({ ...generateRequest('m'), purpose: 'calibrate' }),
    );
    expect(capabilities.get(PROFILE, 'm').incrementalStreaming).toBeNull();
  });
});

describe('cloud-backed Ollama models (finding 12)', () => {
  it('sends no format and carries the schema in the system prompt', async () => {
    const provider = new OllamaProvider({
      http,
      baseUrl: server.origin,
      profile: { id: 'ollama', kind: 'ollama' },
      isCloudBacked: (model) => model === 'remote-alias:latest',
    });
    for (const model of ['gpt-oss:120b-cloud', 'remote-alias:latest']) {
      server.route(
        'POST /api/chat',
        replay({
          contentType: 'application/x-ndjson',
          frames: framesOf(fixture('ollama/chat.ndjson')),
        }),
      );
      const consumed = await consume(provider.streamStructured(generateRequest(model)));
      expect(consumed.elements).toEqual(THREE_ELEMENTS);
    }
    for (const request of server.requests) {
      const body = JSON.parse(request.body) as Record<string, unknown>;
      expect(body).not.toHaveProperty('format');
      expect(body['messages']).toEqual([
        {
          role: 'system',
          content: `${MESSAGES[0]?.content ?? ''}\n\n${schemaInstruction(BATCH_JSON_SCHEMA)}`,
        },
        MESSAGES[1],
      ]);
    }
  });
});

describe('Groq JSON mode output is validated by the consumer (finding 19)', () => {
  it('drops a spec that is valid JSON but fails the schema', async () => {
    const document =
      '{"specs":[{"action":"goto","path":"/"},{"action":"goto"},{"action":"goto","path":"/contact"}]}';
    const sse = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: document }, finish_reason: null }] })}\n\n`,
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ];
    server.route(
      'POST /v1/chat/completions',
      replay({ contentType: 'text/event-stream', frames: sse }),
    );
    const provider = new OpenAICompatibleProvider({
      http,
      baseUrl: `${server.origin}/v1`,
      profile: { id: 'groq', kind: 'groq' },
    });
    const queued: unknown[] = [];
    const consumed = await consume(provider.streamStructured(generateRequest('m')), (spec) => {
      queued.push(spec);
    });
    expect(JSON.parse(consumed.text)).toBeTruthy();
    expect(queued).toEqual([THREE_ELEMENTS[0], THREE_ELEMENTS[2]]);
    expect(server.requests[0]?.body).toContain('"type":"json_object"');
  });
});
