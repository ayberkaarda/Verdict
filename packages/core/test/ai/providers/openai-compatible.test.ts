import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CapabilityTable, type ProviderServerKind } from '../../../src/ai/capabilities.js';
import type { AIProvider } from '../../../src/ai/provider.js';
import {
  OpenAICompatibleProvider,
  schemaInstruction,
  type FallbackRetryInfo,
} from '../../../src/ai/providers/index.js';
import type { SafeHttpClient } from '../../../src/network/safe-http-client.js';
import {
  BATCH_JSON_SCHEMA,
  FULL_DOCUMENT,
  MESSAGES,
  SpecBatchSchema,
  THREE_ELEMENTS,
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

const MODEL = 'qwen2.5-coder-7b-instruct';

describe('OpenAICompatibleProvider', () => {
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

  const stream = (name = 'openai/chat.sse') =>
    replay({ contentType: 'text/event-stream', frames: framesOf(fixture(name)) });

  function build(
    kind: ProviderServerKind,
    options: {
      capabilities?: CapabilityTable;
      beforeFallbackRetry?: (info: FallbackRetryInfo) => boolean;
    } = {},
  ): OpenAICompatibleProvider {
    return new OpenAICompatibleProvider({
      http,
      baseUrl: `${server.origin}/v1/`,
      profile: { id: kind, kind },
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
      ...(options.beforeFallbackRetry === undefined
        ? {}
        : { beforeFallbackRetry: options.beforeFallbackRetry }),
    });
  }

  const bodies = (): Record<string, unknown>[] =>
    server.requests.map((r) => JSON.parse(r.body) as Record<string, unknown>);

  const withSchemaPrompt = [
    {
      role: 'system',
      content: `${MESSAGES[0]?.content ?? ''}\n\n${schemaInstruction(BATCH_JSON_SCHEMA)}`,
    },
    MESSAGES[1],
  ];

  it('uses streaming JSON mode with the schema in the system prompt for Groq', async () => {
    server.route('POST /v1/chat/completions', stream());
    const provider = build('groq');
    const result = provider.streamStructured(generateRequest(MODEL));
    const consumed = await consume(result);
    await result.done;

    expect(bodies()).toEqual([
      {
        model: MODEL,
        messages: withSchemaPrompt,
        stream: true,
        temperature: 0,
        response_format: { type: 'json_object' },
        stream_options: { include_usage: true },
        max_tokens: 4096,
      },
    ]);
    // Never streaming together with a strict json_schema.
    expect(server.requests[0]?.body).not.toContain('json_schema');
    // The output is validated locally with Zod.
    expect(SpecBatchSchema.parse(JSON.parse(consumed.text))).toEqual({ specs: THREE_ELEMENTS });
  });

  it('falls back from json_schema to json_object once, debits the retry and remembers it', async () => {
    server.route('POST /v1/chat/completions', [
      json(fixture('openai/error-json-schema.json'), 400),
      stream(),
      stream(),
    ]);
    const capabilities = new CapabilityTable();
    const retries: FallbackRetryInfo[] = [];
    const provider = build('custom', {
      capabilities,
      beforeFallbackRetry: (info) => {
        retries.push(info);
        return true;
      },
    });

    const first = await consume(provider.streamStructured(generateRequest(MODEL)));
    expect(first.text).toBe(FULL_DOCUMENT);
    expect(retries).toEqual([
      { adapter: 'openai-compatible', profileId: 'custom', model: MODEL, field: 'json_schema' },
    ]);
    const [rejected, retried] = bodies();
    expect(rejected?.['response_format']).toMatchObject({ type: 'json_schema' });
    expect(retried).toMatchObject({
      stream: true,
      messages: withSchemaPrompt,
      response_format: { type: 'json_object' },
      stream_options: { include_usage: true },
    });
    expect(capabilities.get({ id: 'custom', kind: 'custom' }, MODEL).streamingStrictSchema).toBe(
      false,
    );

    // The next request starts in the learned mode: no second rejection, no second debit.
    await consume(provider.streamStructured(generateRequest(MODEL)));
    expect(bodies()[2]?.['response_format']).toEqual({ type: 'json_object' });
    expect(retries).toHaveLength(1);
  });

  it('retries without stream_options and reports null usage', async () => {
    server.route('POST /v1/chat/completions', [
      json(fixture('openai/error-stream-options.json'), 400),
      stream('openai/chat-no-usage.sse'),
    ]);
    const provider = build('vllm');
    const result = provider.streamStructured(generateRequest(MODEL));
    await consume(result);

    const [, retried] = bodies();
    expect(retried).not.toHaveProperty('stream_options');
    expect(retried?.['stream']).toBe(true);
    await expect(result.done).resolves.toEqual({
      usage: { inputTokens: null, outputTokens: null, generationNs: null },
    });
  });

  it('retries without temperature when a reasoning model refuses it', async () => {
    server.route('POST /v1/chat/completions', [
      json(fixture('openai/error-temperature.json'), 400),
      stream(),
    ]);
    const provider = build('openrouter');
    await consume(provider.streamStructured(generateRequest(MODEL)));

    const [first, retried] = bodies();
    expect(first?.['temperature']).toBe(0);
    expect(retried).not.toHaveProperty('temperature');
    expect(retried?.['response_format']).toMatchObject({ type: 'json_schema' });
  });

  it('sends no retry when the call cannot be debited', async () => {
    server.route('POST /v1/chat/completions', [
      json(fixture('openai/error-json-schema.json'), 400),
      stream(),
    ]);
    const provider = build('custom', { beforeFallbackRetry: () => false });
    const consumed = await consume(provider.streamStructured(generateRequest(MODEL)));

    expect(consumed.error).toMatchObject({ name: 'ProviderError', code: 'rejected_field' });
    expect(server.requests).toHaveLength(1);
  });

  it('never drops stream', async () => {
    server.route('POST /v1/chat/completions', [
      json(fixture('openai/error-stream.json'), 400),
      stream(),
    ]);
    const provider = build('custom');
    const consumed = await consume(provider.streamStructured(generateRequest(MODEL)));

    expect(consumed.error).toMatchObject({
      name: 'ProviderError',
      code: 'http_status',
      status: 400,
    });
    expect(server.requests).toHaveLength(1);
  });

  it('retries each rejected field at most once', async () => {
    server.route('POST /v1/chat/completions', [
      json(fixture('openai/error-temperature.json'), 400),
      json(fixture('openai/error-temperature.json'), 400),
      stream(),
    ]);
    const provider = build('custom');
    const consumed = await consume(provider.streamStructured(generateRequest(MODEL)));

    expect(consumed.error).toMatchObject({ name: 'ProviderError', code: 'http_status' });
    expect(server.requests).toHaveLength(2);
  });

  it.each(['lmstudio', 'llamacpp', 'vllm'] as const)(
    'sends no keep_alive for the %s profile',
    async (kind) => {
      server.route('POST /v1/chat/completions', stream());
      const provider: AIProvider = build(kind);
      expect('warmUp' in provider).toBe(false);
      await consume(provider.streamStructured(generateRequest(MODEL)));

      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.body).not.toContain('keep_alive');
    },
  );

  it('uses max_completion_tokens and no temperature for OpenAI reasoning models', async () => {
    server.route('POST /v1/chat/completions', stream());
    const provider = build('openai');
    await consume(provider.streamStructured(generateRequest(MODEL, { model: 'gpt-5-mini' })));

    const [body] = bodies();
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body?.['max_completion_tokens']).toBe(4096);
  });
});
