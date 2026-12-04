import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BudgetExhaustedError, LlmCallBudget } from '../../../src/ai/budget.js';
import { CloudConsentStore, SessionConsents } from '../../../src/ai/consent.js';
import {
  BUILT_IN_PROFILES,
  createProviderHttpClient,
  DynamicSecretSet,
  isInferenceRequest,
  MemorySettingsStore,
  ProviderGate,
  ProviderKeyVault,
  ProviderProfileStore,
  ProviderRefusedError,
  type ProviderProfile,
} from '../../../src/ai/profiles/index.js';
import { SafeHttpError } from '../../../src/network/safe-http-client.js';
import { InMemorySecretStore } from '../../../src/secrets/secret-store.js';
import { startServer, type TestServer } from '../../network/servers.js';
import { FakeAdapter, RecordingTransport, signal } from './fakes.js';

const KEY = 'sk-proj-key-0123456789abcdef';

function builtIn(id: string): ProviderProfile {
  const profile = BUILT_IN_PROFILES.find((entry) => entry.id === id);
  if (profile === undefined) throw new Error(id);
  return profile;
}

const allowAll = { isConsented: () => true };

describe('ProviderGate requests', () => {
  it('attaches the key only in the adapter auth header and strips caller credentials', async () => {
    const transport = new RecordingTransport();
    const gate = ProviderGate.create({
      profile: builtIn('openai'),
      consents: allowAll,
      transport,
      apiKey: { key: KEY, origin: 'https://api.openai.com:443', source: 'keyring' },
    });
    const provider = gate.wrap(
      new FakeAdapter('openai-compatible', builtIn('openai').baseUrl, gate.http),
    );
    await provider.listModels(signal());
    const [call] = transport.calls;
    expect(call?.headers).toEqual({ authorization: `Bearer ${KEY}` });

    const anthropic = new RecordingTransport();
    const anthropicGate = ProviderGate.create({
      profile: builtIn('anthropic'),
      consents: allowAll,
      transport: anthropic,
      apiKey: { key: KEY, origin: 'https://api.anthropic.com:443', source: 'env' },
    });
    const claude = new FakeAdapter('anthropic', builtIn('anthropic').baseUrl, anthropicGate.http);
    const seen: unknown[] = [];
    for await (const chunk of anthropicGate.wrap(claude).streamStructured({
      purpose: 'plan',
      model: 'm',
      messages: [],
      schemaName: 'verdict_plan',
      schema: z.object({}),
      signal: signal(),
      deadlineMs: 1000,
      idleTimeoutMs: 1000,
    }).chunks) {
      seen.push(chunk);
    }
    expect(seen).toHaveLength(1);
    expect(anthropic.calls[0]?.headers).toEqual({
      'content-type': 'application/json',
      'x-api-key': KEY,
    });
    // The key appears nowhere but the one header.
    const withoutHeader = JSON.stringify({ ...anthropic.calls[0], headers: {} });
    expect(withoutHeader).not.toContain(KEY);
  });

  it('never sends a key bound to another origin', async () => {
    const transport = new RecordingTransport();
    const gate = ProviderGate.create({
      profile: { ...builtIn('openai'), baseUrl: 'https://gateway.example.com/v1' },
      consents: allowAll,
      transport,
      apiKey: { key: KEY, origin: 'https://api.openai.com:443', source: 'keyring' },
    });
    await gate.http.request({ url: 'https://gateway.example.com/v1/models' });
    expect(transport.dump()).not.toContain(KEY);
  });

  it('does not send the old key to the new origin after a base URL change, not even for listing', async () => {
    const settings = new MemorySettingsStore();
    const secrets = new InMemorySecretStore();
    const profiles = new ProviderProfileStore(settings, secrets);
    const vault = new ProviderKeyVault(profiles, secrets, new DynamicSecretSet());
    await vault.store('openai', KEY);
    const moved = await profiles.update('openai', { baseUrl: 'https://gateway.example.com/v1' });
    const transport = new RecordingTransport();
    const gate = ProviderGate.create({
      profile: moved,
      consents: new SessionConsents(['https://gateway.example.com']),
      transport,
      apiKey: await vault.resolve('openai', { env: { OPENAI_API_KEY: 'sk-env-0123456789' } }),
    });
    const provider = gate.wrap(new FakeAdapter('openai-compatible', moved.baseUrl, gate.http));
    await provider.listModels(signal());
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.headers).toEqual({});
    expect(transport.dump()).not.toContain(KEY);
    expect(transport.dump()).not.toContain('sk-env-0123456789');
  });

  it('refuses requests to any origin but the profile origin', async () => {
    const transport = new RecordingTransport();
    const gate = ProviderGate.create({
      profile: builtIn('ollama'),
      consents: allowAll,
      transport,
    });
    await expect(
      gate.http.request({ url: 'http://localhost:11435/api/tags' }),
    ).rejects.toMatchObject({ code: 'origin_mismatch' });
    await expect(gate.http.request({ url: 'https://ollama.com/api/tags' })).rejects.toBeInstanceOf(
      ProviderRefusedError,
    );
    expect(() => gate.wrap(new FakeAdapter('ollama', 'http://localhost:9999', gate.http))).toThrow(
      ProviderRefusedError,
    );
    expect(() =>
      gate.wrap(new FakeAdapter('openai-compatible', builtIn('ollama').baseUrl, gate.http)),
    ).toThrow(/Adapter/);
    expect(transport.calls).toEqual([]);
  });

  it('refuses to create a gate for a plain-http non-loopback endpoint', () => {
    let error: unknown;
    try {
      ProviderGate.create({
        profile: { ...builtIn('custom-openai'), baseUrl: 'http://10.1.2.3:8080/v1' },
        consents: allowAll,
        transport: new RecordingTransport(),
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ProviderRefusedError);
    expect(error).toMatchObject({ code: 'endpoint_refused' });
  });

  it('guards streamed exchanges the same way: consent, key and debit', async () => {
    const consents = new CloudConsentStore(new MemorySettingsStore());
    const transport = new RecordingTransport();
    const budget = new LlmCallBudget(1);
    const gate = ProviderGate.create({
      profile: builtIn('anthropic'),
      consents,
      transport,
      budget,
      apiKey: { key: KEY, origin: 'https://api.anthropic.com:443', source: 'keyring' },
    });
    const call = {
      url: 'https://api.anthropic.com/v1/messages',
      method: 'POST' as const,
      headers: { 'x-api-key': 'adapter-supplied', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }),
      deadlineMs: 1000,
      idleTimeoutMs: 1000,
    };
    await expect(gate.http.stream(call)).rejects.toMatchObject({ code: 'consent_required' });
    expect(transport.calls).toEqual([]);
    expect(budget.used).toBe(0);

    consents.grant('https://api.anthropic.com');
    expect(gate.canRetry()).toBe(true);
    const response = await gate.http.stream(call);
    expect(await response.text()).toContain('chunks');
    expect(transport.calls[0]?.headers).toEqual({
      'anthropic-version': '2023-06-01',
      'x-api-key': KEY,
    });
    expect(budget.used).toBe(1);
    expect(gate.canRetry()).toBe(false);
    await expect(gate.http.stream(call)).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(transport.calls).toHaveLength(1);
  });

  it('hands adapters the key only for the bound origin', () => {
    const gate = ProviderGate.create({
      profile: builtIn('openai'),
      consents: allowAll,
      transport: new RecordingTransport(),
      apiKey: { key: KEY, origin: 'https://api.openai.com:443', source: 'keyring' },
    });
    expect(gate.getApiKey('https://api.openai.com:443')).toBe(KEY);
    expect(gate.getApiKey('https://api.openai.com:8443')).toBeNull();
    expect(gate.canRetry()).toBe(true);
  });

  it('recognises inference requests per adapter', () => {
    const url = (path: string) => new URL(`http://localhost:1${path}`);
    expect(isInferenceRequest('openai-compatible', 'POST', url('/v1/chat/completions'), null)).toBe(
      true,
    );
    expect(isInferenceRequest('openai-compatible', 'GET', url('/v1/models'), null)).toBe(false);
    expect(isInferenceRequest('anthropic', 'POST', url('/v1/messages'), null)).toBe(true);
    expect(isInferenceRequest('anthropic', 'POST', url('/v1/messages/count_tokens'), null)).toBe(
      false,
    );
    expect(isInferenceRequest('ollama', 'POST', url('/api/chat'), { messages: [{}] })).toBe(true);
    expect(isInferenceRequest('ollama', 'POST', url('/api/generate'), { prompt: 'x' })).toBe(true);
    expect(
      isInferenceRequest('ollama', 'POST', url('/api/chat'), { messages: [], keep_alive: '5m' }),
    ).toBe(false);
    expect(isInferenceRequest('ollama', 'POST', url('/api/generate'), { model: 'm' })).toBe(false);
  });
});

describe('provider HTTP client', () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  it('refuses a provider redirect to another origin and never forwards the key', async () => {
    const other = await startServer((_req, res) => {
      res.end('{"models":[]}');
    });
    servers.push(other);
    const provider = await startServer((_req, res) => {
      res.writeHead(302, { location: `${other.origin}/v1/models` });
      res.end();
    });
    servers.push(provider);
    const profile: ProviderProfile = {
      ...builtIn('custom-openai'),
      baseUrl: `${provider.origin}/v1`,
    };
    const result = ProviderGate.create({
      profile,
      consents: new CloudConsentStore(new MemorySettingsStore()),
      transport: new RecordingTransport(),
    });
    const client = createProviderHttpClient(result.endpoint);
    try {
      const gate = ProviderGate.create({
        profile,
        consents: allowAll,
        transport: client,
        apiKey: { key: KEY, origin: result.endpoint.origin, source: 'keyring' },
      });
      await expect(gate.http.request({ url: `${provider.origin}/v1/models` })).rejects.toThrow(
        SafeHttpError,
      );
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(other.requests).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
});
