import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProviderError } from '../../../src/ai/providers/index.js';
import type { SafeHttpClient } from '../../../src/network/safe-http-client.js';
import {
  BATCH_JSON_SCHEMA,
  FULL_DOCUMENT,
  HARNESSES,
  SEEDED_KEY,
  THREE_ELEMENTS,
  boundKey,
  consume,
  generateRequest,
} from './harnesses.js';
import {
  LINE_ENDINGS,
  SCALED_CLIENT_TIMEOUT_MS,
  fixture,
  framesOf,
  framesThroughTwoElements,
  loopbackClient,
  replay,
  startMockServer,
  withLineEnding,
  type MockServer,
} from './mock-server.js';

// The shared contract every adapter meets, run against recorded answers replayed by a loopback
// mock. Timeouts are scaled down: the client's default timeout stands in for the 10 s default.
// Every case runs once per line terminator a server may legally send (LF, CRLF, lone CR).

const CASES = HARNESSES.flatMap((harness) =>
  LINE_ENDINGS.map((ending) => ({ harness, ending, label: `${harness.name} (${ending.name})` })),
);

describe.each(CASES)('$label contract', ({ harness, ending }) => {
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

  const recorded = (name: string): string => withLineEnding(fixture(name), ending.eol);
  const frames = (): string[] => framesOf(recorded(harness.streamFixture));
  const routeStream = (options: Partial<Parameters<typeof replay>[0]> = {}): void => {
    server.route(
      harness.streamRoute,
      replay({ contentType: harness.contentType, frames: frames(), ...options }),
    );
  };

  it('sends the exact request body', async () => {
    routeStream();
    const provider = harness.build({ http, origin: server.origin });
    const stream = provider.streamStructured(generateRequest(harness.model));
    await stream.done;

    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(`${request?.method ?? ''} ${new URL(request?.url ?? '', 'http://x').pathname}`).toBe(
      harness.streamRoute,
    );
    expect(request?.headers['content-type']).toBe('application/json');
    for (const [name, value] of Object.entries(harness.extraHeaders)) {
      expect(request?.headers[name]).toBe(value);
    }
    expect(JSON.parse(request?.body ?? '')).toEqual(harness.expectedBody(BATCH_JSON_SCHEMA));
  });

  it('sends the Zod-generated JSON Schema', () => {
    expect(BATCH_JSON_SCHEMA).toMatchObject({
      type: 'object',
      properties: { specs: { type: 'array' } },
      required: ['specs'],
    });
    expect(BATCH_JSON_SCHEMA).not.toHaveProperty('$schema');
  });

  it('streams every delta in order and reports usage', async () => {
    routeStream();
    const provider = harness.build({ http, origin: server.origin });
    const stream = provider.streamStructured(generateRequest(harness.model));
    const consumed = await consume(stream);

    expect(consumed.error).toBeNull();
    expect(consumed.text).toBe(FULL_DOCUMENT);
    expect(consumed.chunkCount).toBe(7);
    expect(consumed.elements).toEqual(THREE_ELEMENTS);
    await expect(stream.done).resolves.toEqual({ usage: harness.usage });
  });

  it('reports null usage when the stream carries none', async () => {
    server.route(
      harness.streamRoute,
      replay({
        contentType: harness.contentType,
        frames: framesOf(recorded(harness.noUsageFixture)),
      }),
    );
    const provider = harness.build({ http, origin: server.origin });
    const stream = provider.streamStructured(generateRequest(harness.model));
    const consumed = await consume(stream);

    expect(consumed.elements).toEqual(THREE_ELEMENTS);
    await expect(stream.done).resolves.toEqual({
      usage: { inputTokens: null, outputTokens: null, generationNs: null },
    });
  });

  it('keeps the two elements that arrived before a mid-stream disconnect', async () => {
    routeStream({ frames: framesThroughTwoElements(frames()), after: 'disconnect' });
    const provider = harness.build({ http, origin: server.origin });
    const stream = provider.streamStructured(generateRequest(harness.model));
    const consumed = await consume(stream);

    expect(consumed.elements).toEqual(THREE_ELEMENTS.slice(0, 2));
    expect(consumed.error).toBeInstanceOf(ProviderError);
    expect((consumed.error as ProviderError).recoverable).toBe(true);
    await expect(stream.done).rejects.toBe(consumed.error);
  });

  it('fails as incomplete when the stream ends cleanly before the model finished', async () => {
    routeStream({ frames: framesThroughTwoElements(frames()), after: 'end' });
    const provider = harness.build({ http, origin: server.origin });
    const consumed = await consume(provider.streamStructured(generateRequest(harness.model)));

    expect(consumed.elements).toHaveLength(2);
    expect(consumed.error).toMatchObject({ name: 'ProviderError', code: 'incomplete' });
  });

  it('stops when the caller aborts', async () => {
    routeStream({ frames: framesThroughTwoElements(frames()), after: 'stall' });
    const controller = new AbortController();
    const provider = harness.build({ http, origin: server.origin });
    const stream = provider.streamStructured(
      generateRequest(harness.model, { signal: controller.signal }),
    );
    const consumed = await consume(stream, (_element, index) => {
      if (index === 1) controller.abort();
    });

    expect(consumed.elements).toHaveLength(2);
    expect(consumed.error).toMatchObject({ name: 'ProviderError', code: 'aborted' });
    expect((consumed.error as ProviderError).recoverable).toBe(false);
  });

  it('is not cut off by the client default timeout while bytes keep trickling', async () => {
    routeStream({ trickleBytes: 16, trickleDelayMs: 15 });
    const provider = harness.build({ http, origin: server.origin });
    const started = performance.now();
    const stream = provider.streamStructured(
      generateRequest(harness.model, { deadlineMs: 20_000, idleTimeoutMs: 200 }),
    );
    const consumed = await consume(stream);
    const elapsed = performance.now() - started;

    expect(consumed.error).toBeNull();
    expect(consumed.elements).toEqual(THREE_ELEMENTS);
    expect(elapsed).toBeGreaterThan(3 * SCALED_CLIENT_TIMEOUT_MS);
    await expect(stream.done).resolves.toEqual({ usage: harness.usage });
  });

  it('fires the idle timeout only when bytes stop', async () => {
    routeStream({ frames: framesThroughTwoElements(frames()), frameDelayMs: 60, after: 'stall' });
    const provider = harness.build({ http, origin: server.origin });
    const started = performance.now();
    const consumed = await consume(
      provider.streamStructured(
        generateRequest(harness.model, { deadlineMs: 20_000, idleTimeoutMs: 150 }),
      ),
    );
    const elapsed = performance.now() - started;

    // 60 ms between frames is under the idle timeout: every frame arrived before it fired.
    expect(consumed.elements).toHaveLength(2);
    expect(consumed.error).toMatchObject({ name: 'ProviderError', code: 'timeout' });
    expect((consumed.error as Error).message).toMatch(/No data received/);
    expect(elapsed).toBeLessThan(5_000);
  });

  it('enforces the total deadline even while bytes keep arriving', async () => {
    routeStream({ trickleBytes: 8, trickleDelayMs: 20 });
    const provider = harness.build({ http, origin: server.origin });
    const consumed = await consume(
      provider.streamStructured(
        generateRequest(harness.model, { deadlineMs: 300, idleTimeoutMs: 200 }),
      ),
    );

    expect(consumed.error).toMatchObject({ name: 'ProviderError', code: 'timeout' });
    expect((consumed.error as Error).message).toMatch(/deadline/);
  });

  it('refuses to follow a redirect', async () => {
    server.route(harness.streamRoute, (_req, res) => {
      res.writeHead(307, { location: 'http://127.0.0.2:9/elsewhere' });
      res.end();
    });
    const provider = harness.build({ http, origin: server.origin });
    const consumed = await consume(provider.streamStructured(generateRequest(harness.model)));

    expect(consumed.error).toMatchObject({ name: 'ProviderError', code: 'redirect_refused' });
    expect(server.requests).toHaveLength(1);
  });

  it('reports a non-success status as an error', async () => {
    server.route(harness.streamRoute, (_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"model crashed"}}');
    });
    const provider = harness.build({ http, origin: server.origin });
    const consumed = await consume(provider.streamStructured(generateRequest(harness.model)));

    expect(consumed.error).toMatchObject({
      name: 'ProviderError',
      code: 'http_status',
      status: 500,
    });
    // Provider-controlled text never reaches the message; the status does.
    expect((consumed.error as Error).message).toContain('500');
    expect((consumed.error as Error).message).not.toContain('model crashed');
  });

  it('lists models', async () => {
    harness.routeModels(server);
    const provider = harness.build({ http, origin: server.origin });
    const models = await provider.listModels(new AbortController().signal);
    expect(models.map((m) => m.id)).toEqual(harness.expectedModels);
  });

  it('sends the key only in the auth header of its own origin', async () => {
    routeStream();
    harness.routeModels(server);
    const getApiKey = boundKey(server.origin, SEEDED_KEY);
    const provider = harness.build({ http, origin: server.origin, getApiKey });
    expect(provider.origin).toBe(server.origin);

    await provider.listModels(new AbortController().signal);
    await consume(provider.streamStructured(generateRequest(harness.model)));

    expect(server.requests.length).toBeGreaterThanOrEqual(2);
    expect(getApiKey.calls.every((origin) => origin === server.origin)).toBe(true);
    for (const request of server.requests) {
      expect(request.headers[harness.authHeader]).toBe(harness.authValue(SEEDED_KEY));
      expect(request.url).not.toContain(SEEDED_KEY);
      expect(request.body).not.toContain(SEEDED_KEY);
      for (const [name, value] of Object.entries(request.headers)) {
        if (name === harness.authHeader) continue;
        expect(String(value)).not.toContain(SEEDED_KEY);
      }
    }
    // The key is fetched per request and never kept on the adapter.
    expect(JSON.stringify(provider)).not.toContain(SEEDED_KEY);
  });

  it('sends no key when the binding belongs to another origin', async () => {
    routeStream();
    harness.routeModels(server);
    const getApiKey = boundKey('https://api.example.com:443', SEEDED_KEY);
    const provider = harness.build({ http, origin: server.origin, getApiKey });

    await provider.listModels(new AbortController().signal);
    await consume(provider.streamStructured(generateRequest(harness.model)));

    expect(getApiKey.calls.length).toBeGreaterThan(0);
    for (const request of server.requests) {
      expect(request.headers[harness.authHeader]).toBeUndefined();
      expect(JSON.stringify(request)).not.toContain(SEEDED_KEY);
    }
  });

  it('never sends a keep_alive request except from Ollama', () => {
    const provider = harness.build({ http, origin: server.origin });
    expect(provider.warmUp !== undefined).toBe(harness.name === 'OllamaProvider');
  });
});
