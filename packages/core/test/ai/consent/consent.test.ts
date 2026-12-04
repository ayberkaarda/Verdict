import { describe, expect, it } from 'vitest';
import {
  anyConsent,
  CloudConsentError,
  CloudConsentStore,
  cloudConsentText,
  parseConsentOrigin,
  SessionConsents,
} from '../../../src/ai/consent.js';
import {
  BUILT_IN_PROFILES,
  MemorySettingsStore,
  OLLAMA_CLOUD_ORIGIN,
  ProviderGate,
  ProviderKeyVault,
  ProviderProfileStore,
  DynamicSecretSet,
  type ProviderProfile,
} from '../../../src/ai/profiles/index.js';
import { InMemorySecretStore } from '../../../src/secrets/secret-store.js';
import { FakeAdapter, RecordingTransport, signal } from '../profiles/fakes.js';
import { Calibrator, MemoryCalibrationCache } from '../../../src/ai/calibrator.js';
import { z } from 'zod';

function builtIn(id: string): ProviderProfile {
  const profile = BUILT_IN_PROFILES.find((entry) => entry.id === id);
  if (profile === undefined) throw new Error(id);
  return profile;
}

function request(model: string) {
  return {
    purpose: 'plan' as const,
    model,
    messages: [{ role: 'user' as const, content: 'hi' }],
    schemaName: 'verdict_plan',
    schema: z.object({ ok: z.boolean() }),
    signal: signal(),
    deadlineMs: 1000,
    idleTimeoutMs: 1000,
  };
}

async function drain(stream: { chunks: AsyncIterable<unknown>; done: Promise<unknown> }) {
  const seen: unknown[] = [];
  for await (const chunk of stream.chunks) seen.push(chunk);
  return stream.done;
}

describe('CloudConsentStore', () => {
  it('stores consents per exact canonical origin', () => {
    const store = new CloudConsentStore(new MemorySettingsStore(), () => 42);
    expect(store.grant('https://api.openai.com')).toEqual({
      origin: 'https://api.openai.com:443',
      grantedAt: 42,
    });
    expect(store.isConsented('https://api.openai.com:443')).toBe(true);
    expect(store.isConsented('https://API.openai.com/')).toBe(true);
    expect(store.isConsented('https://api.openai.com:8443')).toBe(false);
    expect(store.isConsented('http://api.openai.com')).toBe(false);
    expect(store.isConsented('https://openai.com')).toBe(false);
    store.grant('https://api.openai.com:443');
    expect(store.list()).toHaveLength(1);
  });

  it('refuses consent for plain http, paths and garbage', () => {
    const store = new CloudConsentStore(new MemorySettingsStore());
    expect(() => store.grant('http://api.example.com')).toThrow(CloudConsentError);
    expect(() => store.grant('https://api.example.com/v1')).toThrow(CloudConsentError);
    expect(() => store.grant('https://api.example.com/?a=1')).toThrow(CloudConsentError);
    expect(() => store.grant('nope')).toThrow(CloudConsentError);
  });

  it('revokes a consent', () => {
    const store = new CloudConsentStore(new MemorySettingsStore());
    store.grant('https://api.groq.com');
    expect(store.revoke('https://api.groq.com:443')).toBe(true);
    expect(store.revoke('https://api.groq.com:443')).toBe(false);
    expect(store.isConsented('https://api.groq.com')).toBe(false);
  });

  it('parses --allow-cloud-provider origins and combines them with stored consents', () => {
    expect(parseConsentOrigin(' https://api.anthropic.com ')).toBe('https://api.anthropic.com:443');
    const cli = new SessionConsents(['https://api.anthropic.com']);
    expect(cli.list()).toEqual(['https://api.anthropic.com:443']);
    expect(() => new SessionConsents(['https://api.anthropic.com/v1'])).toThrow(CloudConsentError);
    const stored = new CloudConsentStore(new MemorySettingsStore());
    stored.grant('https://api.openai.com');
    const both = anyConsent(stored, cli);
    expect(both.isConsented('https://api.openai.com')).toBe(true);
    expect(both.isConsented('https://api.anthropic.com')).toBe(true);
    expect(both.isConsented('https://api.groq.com')).toBe(false);
  });

  it('names the origin in the dialog text', () => {
    expect(cloudConsentText('https://api.openai.com:443')).toContain(
      'Your API key is sent only to this origin.',
    );
  });
});

describe('ProviderGate consent', () => {
  it('sends no request of any kind to a cloud origin before consent', async () => {
    const consents = new CloudConsentStore(new MemorySettingsStore());
    const transport = new RecordingTransport();
    const profile = builtIn('openai');
    const gate = ProviderGate.create({ profile, consents, transport });
    const raw = new FakeAdapter('openai-compatible', profile.baseUrl, gate.http);
    const provider = gate.wrap(raw);

    // Model listing.
    await expect(provider.listModels(signal())).rejects.toMatchObject({ code: 'consent_required' });
    // Connection test.
    expect(await gate.testConnection(raw, signal())).toMatchObject({
      ok: false,
      code: 'consent_required',
    });
    // Calibration.
    const calibrator = new Calibrator({ cache: new MemoryCalibrationCache(), machineId: 'm' });
    const outcome = await calibrator.ensure({
      roles: { planner: { profileId: 'openai', model: 'gpt-x' }, analyzer: null },
      provider,
      signal: signal(),
      deadlineMs: 1000,
      idleTimeoutMs: 1000,
    });
    expect(outcome.status).toBe('failed');
    // Inference, through the wrapper and directly through the adapter's transport.
    expect(() => provider.streamStructured(request('gpt-x'))).toThrow(/consent/);
    await expect(drain(raw.streamStructured(request('gpt-x')))).rejects.toMatchObject({
      code: 'consent_required',
      origin: 'https://api.openai.com:443',
    });
    expect(transport.calls).toEqual([]);

    consents.grant('https://api.openai.com');
    expect(await gate.testConnection(raw, signal())).toMatchObject({ ok: true });
    expect(transport.calls).toHaveLength(1);
  });

  it('asks again after the base URL changes to another origin', async () => {
    const settings = new MemorySettingsStore();
    const consents = new CloudConsentStore(settings);
    const profiles = new ProviderProfileStore(settings, new InMemorySecretStore());
    consents.grant('https://api.openai.com');
    const moved = await profiles.update('openai', { baseUrl: 'https://gateway.example.com/v1' });
    const transport = new RecordingTransport();
    const gate = ProviderGate.create({ profile: moved, consents, transport });
    expect(gate.missingConsents(null)).toEqual(['https://gateway.example.com:443']);
    const provider = gate.wrap(new FakeAdapter('openai-compatible', moved.baseUrl, gate.http));
    await expect(provider.listModels(signal())).rejects.toMatchObject({
      code: 'consent_required',
      origin: 'https://gateway.example.com:443',
    });
    expect(transport.calls).toEqual([]);
  });

  it('stops all use of an origin when its consent is revoked', async () => {
    const consents = new CloudConsentStore(new MemorySettingsStore());
    consents.grant('https://api.groq.com');
    const transport = new RecordingTransport();
    const profile = builtIn('groq');
    const gate = ProviderGate.create({ profile, consents, transport });
    const provider = gate.wrap(new FakeAdapter('openai-compatible', profile.baseUrl, gate.http));
    await provider.listModels(signal());
    consents.revoke('https://api.groq.com');
    await expect(provider.listModels(signal())).rejects.toMatchObject({ code: 'consent_required' });
    expect(transport.calls).toHaveLength(1);
  });

  it('needs no consent for local and user-trusted endpoints', async () => {
    const consents = new CloudConsentStore(new MemorySettingsStore());
    for (const id of ['ollama', 'lmstudio', 'custom-openai']) {
      const transport = new RecordingTransport();
      const profile = builtIn(id);
      const gate = ProviderGate.create({ profile, consents, transport });
      const provider = gate.wrap(new FakeAdapter(profile.adapter, profile.baseUrl, gate.http));
      await provider.listModels(signal());
      expect(transport.calls).toHaveLength(1);
      expect(gate.destination(null).badge).toBe(false);
    }
  });

  it('requires the Ollama cloud consent for a -cloud model and shows the badge', async () => {
    const consents = new CloudConsentStore(new MemorySettingsStore());
    const transport = new RecordingTransport();
    const profile = builtIn('ollama');
    const gate = ProviderGate.create({ profile, consents, transport });
    const raw = new FakeAdapter('ollama', profile.baseUrl, gate.http);
    const provider = gate.wrap(raw);

    expect(gate.destination('gpt-oss:120b-cloud')).toMatchObject({
      locality: 'cloud',
      badge: true,
    });
    expect(() => provider.streamStructured(request('gpt-oss:120b-cloud'))).toThrow(/ollama\.com/);
    await expect(provider.warmUp?.('gpt-oss:120b-cloud', signal())).rejects.toMatchObject({
      code: 'consent_required',
      origin: OLLAMA_CLOUD_ORIGIN,
    });
    // The adapter sending on its own is stopped at the transport, from the body's model name.
    await expect(drain(raw.streamStructured(request('gpt-oss:120b-cloud')))).rejects.toMatchObject({
      code: 'consent_required',
    });
    expect(transport.calls).toEqual([]);

    // A local model on the same endpoint needs nothing but one local listing to classify it.
    await drain(provider.streamStructured(request('qwen2.5-coder:7b')));
    expect(transport.calls.map((call) => call.method)).toEqual(['GET', 'POST']);

    consents.grant(OLLAMA_CLOUD_ORIGIN);
    await drain(provider.streamStructured(request('gpt-oss:120b-cloud')));
    expect(transport.calls).toHaveLength(3);
  });

  it('treats models the server reports as remote as cloud after listing', async () => {
    const consents = new CloudConsentStore(new MemorySettingsStore());
    const transport = new RecordingTransport((call) =>
      call.method === 'GET'
        ? { json: { models: [{ id: 'remote-llm:latest', cloudBacked: true }] } }
        : { json: { chunks: ['{}'], usage: null } },
    );
    const profile = builtIn('ollama');
    const gate = ProviderGate.create({ profile, consents, transport });
    const provider = gate.wrap(new FakeAdapter('ollama', profile.baseUrl, gate.http));
    await provider.listModels(signal());
    expect(gate.destination('remote-llm:latest').badge).toBe(true);
    expect(() => provider.streamStructured(request('remote-llm:latest'))).toThrow(/consent/);
    expect(transport.calls).toHaveLength(1);
  });

  it('applies consent to the CLI flag the same way', async () => {
    const transport = new RecordingTransport();
    const profile = builtIn('anthropic');
    const gate = ProviderGate.create({
      profile,
      consents: new SessionConsents(['https://api.anthropic.com']),
      transport,
    });
    const provider = gate.wrap(new FakeAdapter('anthropic', profile.baseUrl, gate.http));
    await provider.listModels(signal());
    expect(transport.calls[0]?.url).toBe('https://api.anthropic.com/v1/models');
  });

  it('sends the key only after the vault resolves it for the consented origin', async () => {
    const settings = new MemorySettingsStore();
    const secrets = new InMemorySecretStore();
    const profiles = new ProviderProfileStore(settings, secrets);
    const vault = new ProviderKeyVault(profiles, secrets, new DynamicSecretSet());
    await vault.store('openai', 'sk-proj-abcdef0123456789');
    const consents = new CloudConsentStore(settings);
    consents.grant('https://api.openai.com');
    const transport = new RecordingTransport();
    const gate = ProviderGate.create({
      profile: profiles.require('openai'),
      consents,
      transport,
      apiKey: await vault.resolve('openai'),
    });
    const provider = gate.wrap(
      new FakeAdapter('openai-compatible', profiles.require('openai').baseUrl, gate.http),
    );
    await provider.listModels(signal());
    expect(transport.calls[0]?.headers['authorization']).toBe('Bearer sk-proj-abcdef0123456789');
  });
});
