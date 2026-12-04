import { describe, expect, it } from 'vitest';
import {
  DynamicSecretSet,
  MemorySettingsStore,
  ProviderKeyVault,
  ProviderProfileStore,
} from '../../../src/ai/profiles/index.js';
import type { SecretStore } from '../../../src/secrets/secret-store.js';

const KEY_A = 'sk-origin-a-0123456789abcdef';
const KEY_B = 'sk-origin-b-0123456789abcdef';

/**
 * A keyring that can go offline: while offline, writes land in session memory and deletes fail,
 * as the keyring-backed store does after its backend disappears. `restart()` keeps only what
 * reached the persistent keyring.
 */
class FlakyKeyring implements SecretStore {
  readonly sessionReason = null;
  online = true;
  readonly persistent: Map<string, string>;
  readonly session = new Map<string, string>();

  constructor(persistent = new Map<string, string>()) {
    this.persistent = persistent;
  }

  get persistence(): 'keyring' | 'session' {
    return this.online ? 'keyring' : 'session';
  }

  restart(): FlakyKeyring {
    return new FlakyKeyring(this.persistent);
  }

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.session.get(key) ?? this.persistent.get(key) ?? null);
  }

  set(key: string, secret: string): Promise<void> {
    (this.online ? this.persistent : this.session).set(key, secret);
    return Promise.resolve();
  }

  delete(key: string): Promise<boolean> {
    if (!this.online) return Promise.reject(new Error('keyring unavailable'));
    const removed = this.persistent.delete(key);
    return Promise.resolve(this.session.delete(key) || removed);
  }

  has(key: string): Promise<boolean> {
    return Promise.resolve(this.session.has(key) || this.persistent.has(key));
  }

  onPersistenceChange(): () => void {
    return () => undefined;
  }
}

function open(settings: MemorySettingsStore, secrets: SecretStore) {
  const profiles = new ProviderProfileStore(settings, secrets);
  const vault = new ProviderKeyVault(profiles, secrets, new DynamicSecretSet());
  return { profiles, vault };
}

describe('keyring references (finding 1)', () => {
  it('never returns origin A key for origin B after a failed delete and a restart', async () => {
    const settings = new MemorySettingsStore();
    const keyring = new FlakyKeyring();
    const before = open(settings, keyring);
    await before.vault.store('openai', KEY_A);

    keyring.online = false;
    await before.profiles.update('openai', { baseUrl: 'https://gateway.example.com/v1' });
    await before.vault.store('openai', KEY_B);
    expect((await before.vault.resolve('openai'))?.key).toBe(KEY_B);
    // A's key survived in the persistent keyring because its delete failed.
    expect([...keyring.persistent.values()].some((value) => value.includes(KEY_A))).toBe(true);

    const restarted = keyring.restart();
    const after = open(settings, restarted);
    expect(after.profiles.require('openai').apiKeyRef?.origin).toBe(
      'https://gateway.example.com:443',
    );
    expect(await after.vault.resolve('openai')).toBeNull();
    expect(await after.vault.status('openai')).toBe('none');
  });

  it('gives each binding its own reference, keyed by profile and origin', async () => {
    const settings = new MemorySettingsStore();
    const keyring = new FlakyKeyring();
    const { profiles, vault } = open(settings, keyring);
    await vault.store('openai', KEY_A);
    const first = profiles.require('openai').apiKeyRef?.ref;
    await profiles.update('openai', { baseUrl: 'https://gateway.example.com/v1' });
    await vault.store('openai', KEY_B);
    const second = profiles.require('openai').apiKeyRef?.ref;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  it('verifies the stored binding on read', async () => {
    const settings = new MemorySettingsStore();
    const keyring = new FlakyKeyring();
    const { profiles, vault } = open(settings, keyring);
    await vault.store('openai', KEY_A);
    const ref = profiles.require('openai').apiKeyRef?.ref ?? '';
    const moved = await profiles.update('anthropic', { label: 'Claude' });
    // A tampered binding that points another profile at this keyring entry yields nothing.
    profiles.setKeyBinding(moved.id, { ref, origin: 'https://api.anthropic.com:443' });
    expect(await vault.resolve('anthropic')).toBeNull();
    expect(await vault.status('anthropic')).toBe('none');
    expect((await vault.resolve('openai'))?.key).toBe(KEY_A);
  });
});
