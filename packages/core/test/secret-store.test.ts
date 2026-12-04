import { describe, expect, it, vi } from 'vitest';
import {
  createSecretStore,
  InMemorySecretStore,
  KeyringSecretStore,
  type KeyringEntry,
  type KeyringEntryFactory,
} from '@verdict/core';

/** A fake OS keyring: one map per service, recording which entries were created. */
function fakeKeyring(): {
  factory: KeyringEntryFactory;
  data: Map<string, string>;
  calls: string[];
} {
  const data = new Map<string, string>();
  const calls: string[] = [];
  const factory = vi.fn((service: string, account: string): KeyringEntry => {
    const key = `${service}/${account}`;
    calls.push(key);
    return {
      getPassword: () => Promise.resolve(data.get(key) ?? null),
      setPassword: (password) => {
        data.set(key, password);
        return Promise.resolve();
      },
      deleteCredential: () => Promise.resolve(data.delete(key)),
    };
  });
  return { factory, data, calls };
}

describe('InMemorySecretStore', () => {
  it('stores, reads, replaces and deletes secrets for the session', async () => {
    const store = new InMemorySecretStore();
    expect(store.persistence).toBe('session');
    expect(await store.get('provider:openai')).toBeNull();
    expect(await store.has('provider:openai')).toBe(false);
    await store.set('provider:openai', 'sk-one');
    await store.set('provider:openai', 'sk-two');
    expect(await store.get('provider:openai')).toBe('sk-two');
    expect(await store.has('provider:openai')).toBe(true);
    expect(await store.delete('provider:openai')).toBe(true);
    expect(await store.delete('provider:openai')).toBe(false);
    expect(await store.get('provider:openai')).toBeNull();
  });

  it('rejects empty keys', async () => {
    await expect(new InMemorySecretStore().set('', 'x')).rejects.toThrow(RangeError);
  });
});

describe('KeyringSecretStore', () => {
  it('maps keys to accounts under the service name', async () => {
    const keyring = fakeKeyring();
    const store = new KeyringSecretStore(keyring.factory, 'verdict-test');
    expect(store.persistence).toBe('keyring');
    expect(store.sessionReason).toBeNull();
    await store.set('cred:login', 'hunter22');
    expect(keyring.data.get('verdict-test/cred:login')).toBe('hunter22');
    expect(await store.get('cred:login')).toBe('hunter22');
    expect(await store.has('cred:login')).toBe(true);
    expect(await store.delete('cred:login')).toBe(true);
    expect(await store.has('cred:login')).toBe(false);
  });
});

describe('createSecretStore', () => {
  it('uses the OS keyring on Windows without probing', async () => {
    const keyring = fakeKeyring();
    const probe = vi.fn(() => Promise.resolve(false));
    const store = await createSecretStore({
      platform: 'win32',
      entryFactory: keyring.factory,
      probeSecretService: probe,
    });
    expect(store.persistence).toBe('keyring');
    expect(probe).not.toHaveBeenCalled();
  });

  it('uses the Secret Service on Linux when it answers', async () => {
    const keyring = fakeKeyring();
    const store = await createSecretStore({
      platform: 'linux',
      entryFactory: keyring.factory,
      probeSecretService: () => Promise.resolve(true),
    });
    expect(store.persistence).toBe('keyring');
  });

  it('falls back to session-only storage on Linux without a Secret Service', async () => {
    const keyring = fakeKeyring();
    const store = await createSecretStore({
      platform: 'linux',
      entryFactory: keyring.factory,
      probeSecretService: () => Promise.resolve(false),
    });
    expect(store.persistence).toBe('session');
    expect(store.sessionReason).toMatch(/Secret Service/);
    await store.set('provider:anthropic', 'sk-ant-secret');
    expect(await store.get('provider:anthropic')).toBe('sk-ant-secret');
    // Nothing reached the OS keyring (and therefore nothing reached keyutils).
    expect(keyring.factory).not.toHaveBeenCalled();
    expect(keyring.data.size).toBe(0);
  });

  it('probes through a Secret Service entry by default and falls back when the read fails', async () => {
    const calls: string[] = [];
    const failing: KeyringEntryFactory = (service, account) => {
      calls.push(`${service}/${account}`);
      return {
        getPassword: () => Promise.reject(new Error('org.freedesktop.secrets not provided')),
        setPassword: () => Promise.reject(new Error('unexpected write')),
        deleteCredential: () => Promise.reject(new Error('unexpected delete')),
      };
    };
    const store = await createSecretStore({ platform: 'linux', entryFactory: failing });
    expect(store.persistence).toBe('session');
    expect(calls).toEqual(['verdict/__verdict_probe__']);
  });
});
