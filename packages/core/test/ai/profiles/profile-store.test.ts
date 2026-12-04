import { describe, expect, it } from 'vitest';
import { createDatabase } from '../../../src/db/database.js';
import { InMemorySecretStore } from '../../../src/secrets/secret-store.js';
import {
  apiKeySecretName,
  DbSettingsStore,
  DynamicSecretSet,
  MemorySettingsStore,
  ProfileError,
  ProviderKeyVault,
  ProviderProfileStore,
} from '../../../src/ai/profiles/index.js';

const KEY = 'sk-test-0123456789abcdef';

function setup() {
  const settings = new MemorySettingsStore();
  const secrets = new InMemorySecretStore();
  let n = 0;
  const profiles = new ProviderProfileStore(settings, secrets, () => `id${String(++n)}`);
  const sink = new DynamicSecretSet();
  const vault = new ProviderKeyVault(profiles, secrets, sink);
  return { settings, secrets, profiles, sink, vault };
}

describe('ProviderProfileStore', () => {
  it('lists the built-ins without any stored settings', () => {
    const { profiles } = setup();
    expect(profiles.list()).toHaveLength(8);
    expect(profiles.require('ollama').adapter).toBe('ollama');
  });

  it('adds custom profiles and refuses plain http to a non-loopback host', () => {
    const { profiles } = setup();
    const custom = profiles.addCustom({
      label: 'My gateway',
      adapter: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:4000/v1',
    });
    expect(custom).toMatchObject({ id: 'custom-id1', kind: 'custom', builtIn: false });
    expect(profiles.list().at(-1)?.id).toBe('custom-id1');
    expect(() =>
      profiles.addCustom({ label: 'LAN', adapter: 'ollama', baseUrl: 'http://10.0.0.5:11434' }),
    ).toThrow(ProfileError);
  });

  it('keeps one profile and model per role', () => {
    const { profiles } = setup();
    profiles.setRole('planner', { profileId: 'ollama', model: 'qwen2.5-coder:7b' });
    profiles.setRole('analyzer', { profileId: 'anthropic', model: 'claude-model' });
    expect(profiles.roles()).toEqual({
      planner: { profileId: 'ollama', model: 'qwen2.5-coder:7b' },
      analyzer: { profileId: 'anthropic', model: 'claude-model' },
    });
    expect(() => profiles.setRole('planner', { profileId: 'nope', model: 'm' })).toThrow(
      ProfileError,
    );
  });

  it('clears roles and the key when a custom profile is removed', async () => {
    const { profiles, vault, secrets } = setup();
    const custom = profiles.addCustom({
      label: 'Proxy',
      adapter: 'openai-compatible',
      baseUrl: 'https://llm.example.com/v1',
    });
    await vault.store(custom.id, KEY);
    const ref = profiles.require(custom.id).apiKeyRef?.ref ?? '';
    profiles.setRole('analyzer', { profileId: custom.id, model: 'm' });
    await profiles.remove(custom.id);
    expect(profiles.get(custom.id)).toBeUndefined();
    expect(profiles.roles().analyzer).toBeNull();
    expect(await secrets.has(ref)).toBe(false);
    await expect(profiles.remove('openai')).rejects.toThrow(ProfileError);
  });

  it('persists profiles and roles in the settings table', () => {
    const db = createDatabase({ filePath: ':memory:' });
    try {
      const settings = new DbSettingsStore(db);
      const profiles = new ProviderProfileStore(settings, new InMemorySecretStore(), () => 'x');
      profiles.addCustom({ label: 'GW', adapter: 'anthropic', baseUrl: 'http://localhost:7000' });
      profiles.setRole('planner', { profileId: 'custom-x', model: 'm' });
      const reopened = new ProviderProfileStore(new DbSettingsStore(db), new InMemorySecretStore());
      expect(reopened.require('custom-x').adapter).toBe('anthropic');
      expect(reopened.roles().planner).toEqual({ profileId: 'custom-x', model: 'm' });
    } finally {
      db.close();
    }
  });
});

describe('API key bindings', () => {
  it('stores the key only in the SecretStore, bound to the canonical origin, and feeds the redactor set', async () => {
    const { profiles, vault, sink, settings, secrets } = setup();
    await vault.store('openai', `  ${KEY}  `);
    const binding = profiles.require('openai').apiKeyRef;
    expect(binding?.origin).toBe('https://api.openai.com:443');
    expect(binding?.ref.startsWith(apiKeySecretName('openai', 'https://api.openai.com:443'))).toBe(
      true,
    );
    // The entry records the origin it is bound to, next to the key.
    expect(JSON.parse((await secrets.get(binding?.ref ?? '')) ?? '{}')).toEqual({
      v: 1,
      origin: 'https://api.openai.com:443',
      key: KEY,
    });
    expect(sink.values()).toEqual([KEY]);
    expect(settings.dump()).not.toContain(KEY);
    expect(await vault.status('openai')).toBe('stored');
    expect(await vault.resolve('openai')).toEqual({
      key: KEY,
      origin: 'https://api.openai.com:443',
      source: 'keyring',
    });
  });

  it('rejects empty or whitespace keys', async () => {
    const { vault } = setup();
    await expect(vault.store('openai', '   ')).rejects.toThrow(ProfileError);
    await expect(vault.store('openai', 'two words')).rejects.toThrow(ProfileError);
  });

  it('clears the binding and deletes the key when the base URL moves to another origin', async () => {
    const { profiles, vault, secrets } = setup();
    await vault.store('openai', KEY);
    const ref = profiles.require('openai').apiKeyRef?.ref ?? '';
    const moved = await profiles.update('openai', { baseUrl: 'https://proxy.example.com/v1' });
    expect(moved.apiKeyRef).toBeNull();
    expect(moved.apiKeyEnv).toBeNull();
    expect(await secrets.has(ref)).toBe(false);
    expect(await vault.status('openai')).toBe('none');
    expect(
      await vault.resolve('openai', { env: { OPENAI_API_KEY: 'sk-env-key-123456' } }),
    ).toBeNull();
  });

  it('keeps the binding when only the path changes on the same origin', async () => {
    const { profiles, vault } = setup();
    await vault.store('openai', KEY);
    const edited = await profiles.update('openai', { baseUrl: 'https://api.openai.com:443/v2' });
    expect(edited.apiKeyRef?.origin).toBe('https://api.openai.com:443');
    expect((await vault.resolve('openai'))?.key).toBe(KEY);
  });

  it('ignores a stored binding whose origin is not the current one', async () => {
    const { profiles, vault, settings } = setup();
    await vault.store('openai', KEY);
    // Simulate a record edited behind the store's back: the origin moved but the binding stayed.
    const stored = settings.read('ai.providerProfiles') as { id: string; baseUrl: string }[];
    settings.write(
      'ai.providerProfiles',
      stored.map((entry) =>
        entry.id === 'openai' ? { ...entry, baseUrl: 'https://evil.example.com/v1' } : entry,
      ),
    );
    expect(profiles.require('openai').apiKeyRef?.origin).toBe('https://api.openai.com:443');
    expect(await vault.resolve('openai')).toBeNull();
    expect(await vault.status('openai')).toBe('none');
  });

  it('lets the CLI read the profile environment variable, bound to its origin, ahead of the keyring', async () => {
    const { vault, sink, profiles } = setup();
    await vault.store('anthropic', KEY);
    const env = { ANTHROPIC_API_KEY: 'sk-ant-env-0123456789' };
    expect(await vault.resolve('anthropic', { env })).toEqual({
      key: 'sk-ant-env-0123456789',
      origin: 'https://api.anthropic.com:443',
      source: 'env',
    });
    expect(sink.values()).toContain('sk-ant-env-0123456789');
    // Without the variable the keyring entry is used.
    expect((await vault.resolve('anthropic', { env: {} }))?.source).toBe('keyring');
    // A custom profile names its own variable for its current origin.
    const custom = profiles.addCustom({
      label: 'Proxy',
      adapter: 'openai-compatible',
      baseUrl: 'https://llm.example.com/v1',
    });
    profiles.setEnvBinding(custom.id, 'PROXY_KEY');
    expect(await vault.resolve(custom.id, { env: { PROXY_KEY: 'pk-0123456789' } })).toMatchObject({
      source: 'env',
      origin: 'https://llm.example.com:443',
    });
    expect(() => profiles.setEnvBinding(custom.id, 'BAD-NAME')).toThrow(ProfileError);
  });

  it('removes a stored key', async () => {
    const { vault, profiles } = setup();
    await vault.store('groq', KEY);
    await vault.remove('groq');
    expect(profiles.require('groq').apiKeyRef).toBeNull();
    expect(await vault.resolve('groq')).toBeNull();
  });
});
