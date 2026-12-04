import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CapabilityTable } from '../../../src/ai/capabilities.js';
import {
  AnthropicProvider,
  anthropicOutputSchema,
  type FallbackRetryInfo,
} from '../../../src/ai/providers/index.js';
import type { SafeHttpClient } from '../../../src/network/safe-http-client.js';
import {
  BATCH_JSON_SCHEMA,
  MESSAGES,
  SEEDED_KEY,
  THREE_ELEMENTS,
  boundKey,
  consume,
  generateRequest,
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

const PROFILE = { id: 'anthropic', kind: 'anthropic' } as const;

describe('AnthropicProvider', () => {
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

  function build(
    options: {
      capabilities?: CapabilityTable;
      beforeFallbackRetry?: (info: FallbackRetryInfo) => boolean;
    } = {},
  ): AnthropicProvider {
    return new AnthropicProvider({
      http,
      baseUrl: server.origin,
      profile: PROFILE,
      getApiKey: boundKey(server.origin, SEEDED_KEY),
      ...options,
    });
  }

  const sse = (name: string) =>
    replay({ contentType: 'text/event-stream', frames: framesOf(fixture(name)) });
  const bodies = (): Record<string, unknown>[] =>
    server.requests.map((r) => JSON.parse(r.body) as Record<string, unknown>);

  it('emits the first spec while later specs are still being generated', async () => {
    const frames = framesOf(fixture('anthropic/messages-tool.sse'));
    const firstElementFrame = frames.findIndex((frame) => frame.includes('\\"path\\":\\"/\\"}'));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.route(
      'POST /v1/messages',
      replay({
        contentType: 'text/event-stream',
        frames,
        // Generation keeps going after the first element: the rest arrives over time.
        frameDelayMs: 30,
        gate: { afterFrame: firstElementFrame, wait: gate },
      }),
    );
    const capabilities = new CapabilityTable();
    const provider = build({ capabilities });

    let firstBeforeRest = false;
    let released = false;
    const consumed = await consume(
      provider.streamStructured(generateRequest('claude-haiku-4-5')),
      (_element, index) => {
        if (index === 0) {
          firstBeforeRest = !released;
          released = true;
          release();
        }
      },
    );

    expect(firstElementFrame).toBeGreaterThan(0);
    expect(firstBeforeRest).toBe(true);
    expect(consumed.elements).toEqual(THREE_ELEMENTS);
    const learned = capabilities.get(PROFILE, 'claude-haiku-4-5');
    expect(learned.toolInputStreaming).toBe(true);
    expect(capabilities.generationMode(PROFILE, 'claude-haiku-4-5')).toBe('overlapped');
  });

  it('takes usage.output_tokens from the final message_delta', async () => {
    server.route('POST /v1/messages', sse('anthropic/messages-tool.sse'));
    const result = build().streamStructured(generateRequest('claude-haiku-4-5'));
    await consume(result);
    // message_start reports output_tokens 1; the final message_delta reports 61.
    await expect(result.done).resolves.toEqual({
      usage: { inputTokens: 512, outputTokens: 61, generationNs: null },
    });
  });

  it('uses the native JSON-schema output for models that refuse forced tool use', async () => {
    server.route('POST /v1/messages', sse('anthropic/messages-json.sse'));
    const result = build().streamStructured(generateRequest('claude-opus-5-5'));
    const consumed = await consume(result);

    expect(bodies()).toEqual([
      {
        model: 'claude-opus-5-5',
        system: MESSAGES[0]?.content,
        messages: [MESSAGES[1]],
        max_tokens: 4096,
        stream: true,
        output_config: {
          format: { type: 'json_schema', schema: anthropicOutputSchema(BATCH_JSON_SCHEMA) },
        },
      },
    ]);
    // Only the text block is output; the thinking block is ignored.
    expect(consumed.elements).toEqual(THREE_ELEMENTS);
    await expect(result.done).resolves.toEqual({
      usage: { inputTokens: 512, outputTokens: 140, generationNs: null },
    });
  });

  it('learns from a rejected forced tool_choice and retries in JSON output mode', async () => {
    server.route('POST /v1/messages', [
      json(fixture('anthropic/error-tool-choice.json'), 400),
      json(fixture('anthropic/error-temperature.json'), 400),
      sse('anthropic/messages-json.sse'),
    ]);
    const capabilities = new CapabilityTable();
    const retries: string[] = [];
    const provider = build({
      capabilities,
      beforeFallbackRetry: (info) => {
        retries.push(info.field);
        return true;
      },
    });
    const consumed = await consume(provider.streamStructured(generateRequest('claude-next-1')));

    expect(consumed.elements).toEqual(THREE_ELEMENTS);
    expect(retries).toEqual(['tool_choice', 'temperature']);
    const [first, second, third] = bodies();
    expect(first).toHaveProperty('tool_choice');
    expect(second).toHaveProperty('output_config');
    expect(second).not.toHaveProperty('tools');
    expect(third).not.toHaveProperty('temperature');
    expect(capabilities.get(PROFILE, 'claude-next-1')).toMatchObject({
      forcedToolChoice: false,
      temperature: false,
    });
  });

  it('switches to JSON output when tool input is known not to stream incrementally', async () => {
    server.route('POST /v1/messages', sse('anthropic/messages-json.sse'));
    const capabilities = new CapabilityTable([
      { profileId: 'anthropic', model: 'claude-haiku-4-5', learned: { toolInputStreaming: false } },
    ]);
    await consume(build({ capabilities }).streamStructured(generateRequest('claude-haiku-4-5')));

    expect(bodies()[0]).toHaveProperty('output_config');
    expect(bodies()[0]).not.toHaveProperty('tool_choice');
  });

  it('follows /v1/models pagination with the key and version headers', async () => {
    server.route('GET /v1/models', [
      json(fixture('anthropic/models-page-1.json')),
      json(fixture('anthropic/models-page-2.json')),
    ]);
    const models = await build().listModels(new AbortController().signal);

    expect(models).toEqual([
      { id: 'claude-opus-5-5', cloudBacked: false },
      { id: 'claude-sonnet-5-5', cloudBacked: false },
      { id: 'claude-haiku-5-5', cloudBacked: false },
      { id: 'claude-haiku-4-5', cloudBacked: false },
    ]);
    expect(server.requests.map((r) => r.url)).toEqual([
      '/v1/models?limit=100',
      '/v1/models?limit=100&after_id=claude-sonnet-5-5',
    ]);
    for (const request of server.requests) {
      expect(request.headers['x-api-key']).toBe(SEEDED_KEY);
      expect(request.headers['anthropic-version']).toBe('2023-06-01');
      expect(request.headers.authorization).toBeUndefined();
    }
  });

  it('reports an error event inside the stream', async () => {
    const frames = framesOf(fixture('anthropic/messages-tool.sse')).slice(0, 4);
    frames.push(
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
    );
    server.route('POST /v1/messages', replay({ contentType: 'text/event-stream', frames }));
    const consumed = await consume(build().streamStructured(generateRequest('claude-haiku-4-5')));

    expect(consumed.error).toMatchObject({ code: 'stream_error' });
    expect((consumed.error as Error).message).toBe('The provider reported an error mid-stream');
  });

  it('reports a refusal', async () => {
    const raw = fixture('anthropic/messages-tool.sse').replace(
      '"stop_reason":"tool_use"',
      '"stop_reason":"refusal"',
    );
    server.route(
      'POST /v1/messages',
      replay({ contentType: 'text/event-stream', frames: framesOf(raw) }),
    );
    const result = build().streamStructured(generateRequest('claude-haiku-4-5'));
    const consumed = await consume(result);

    expect(consumed.error).toMatchObject({ code: 'refused' });
    await expect(result.done).rejects.toMatchObject({ code: 'refused' });
  });
});
