import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OllamaProvider, isOllamaCloudModel } from '../../../src/ai/providers/index.js';
import type { SafeHttpClient } from '../../../src/network/safe-http-client.js';
import { consume, generateRequest } from './harnesses.js';
import {
  fixture,
  framesOf,
  json,
  loopbackClient,
  replay,
  startMockServer,
  type MockServer,
} from './mock-server.js';

describe('OllamaProvider', () => {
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

  const build = (keepAlive?: string): OllamaProvider =>
    new OllamaProvider({
      http,
      baseUrl: server.origin,
      profile: { id: 'ollama', kind: 'ollama' },
      ...(keepAlive === undefined ? {} : { keepAlive }),
    });

  it('flags cloud-backed models from /api/tags', async () => {
    server.route('GET /api/tags', json(fixture('ollama/tags.json')));
    const models = await build().listModels(new AbortController().signal);

    expect(models).toEqual([
      { id: 'qwen2.5-coder:7b', cloudBacked: false },
      { id: 'gpt-oss:120b-cloud', cloudBacked: true },
      { id: 'deepseek-v3.1:671b', cloudBacked: true },
    ]);
  });

  it.each([
    ['gpt-oss:120b-cloud', true],
    ['qwen3-coder:cloud', true],
    ['llama3.2:3b', false],
    ['cloudy-model:7b', false],
  ])('classifies %s as cloud-backed: %s', (name, expected) => {
    expect(isOllamaCloudModel(name)).toBe(expected);
  });

  it('warms the model up with keep_alive and no completion', async () => {
    server.route(
      'POST /api/chat',
      json(
        '{"model":"qwen2.5-coder:7b","created_at":"2026-12-01T10:00:00Z","message":{"role":"assistant","content":""},"done_reason":"load","done":true}',
      ),
    );
    await build('30m').warmUp('qwen2.5-coder:7b', new AbortController().signal);

    expect(server.requests).toHaveLength(1);
    expect(JSON.parse(server.requests[0]?.body ?? '')).toEqual({
      model: 'qwen2.5-coder:7b',
      messages: [],
      stream: false,
      keep_alive: '30m',
    });
  });

  it('reports a missing model on warm-up', async () => {
    server.route(
      'POST /api/chat',
      json('{"error":"model \\"nope\\" not found, try pulling it first"}', 404),
    );
    await expect(build().warmUp('nope', new AbortController().signal)).rejects.toMatchObject({
      code: 'http_status',
      status: 404,
    });
  });

  it('treats a zero eval_duration as unreported', async () => {
    const raw = fixture('ollama/chat.ndjson').replace(
      '"eval_duration":1450000000',
      '"eval_duration":0',
    );
    server.route(
      'POST /api/chat',
      replay({ contentType: 'application/x-ndjson', frames: framesOf(raw) }),
    );
    const result = build().streamStructured(generateRequest('qwen2.5-coder:7b'));
    await consume(result);

    await expect(result.done).resolves.toEqual({
      usage: { inputTokens: 412, outputTokens: 58, generationNs: null },
    });
  });

  it('reports an error line inside the stream', async () => {
    const frames = framesOf(fixture('ollama/chat.ndjson')).slice(0, 2);
    frames.push('{"error":"an error was encountered while running the model: unexpected EOF"}\n');
    server.route('POST /api/chat', replay({ contentType: 'application/x-ndjson', frames }));
    const consumed = await consume(build().streamStructured(generateRequest('qwen2.5-coder:7b')));

    expect(consumed.error).toMatchObject({ code: 'stream_error' });
  });
});
