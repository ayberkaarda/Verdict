import { describe, expect, it, vi } from 'vitest';
import {
  KeyringSecretStore,
  SecretInaccessibleError,
  type KeyringEntryFactory,
  type PersistenceChange,
} from '@verdict/core';

/** A fake keyring that can be switched off, as when the Secret Service goes away mid-session. */
function switchableKeyring(mode: 'throw-on-construct' | 'reject' = 'reject') {
  const data = new Map<string, string>();
  const state = { up: true };
  const down = (): Promise<never> =>
    Promise.reject(new Error('Platform secure storage failure: org.freedesktop.secrets gone'));
  const factory: KeyringEntryFactory = (service, account) => {
    const key = `${service}/${account}`;
    if (!state.up && mode === 'throw-on-construct') {
      throw new Error('No storage access: the Secret Service is not available');
    }
    return {
      getPassword: () => (state.up ? Promise.resolve(data.get(key) ?? null) : down()),
      setPassword: (password) => {
        if (!state.up) return down();
        data.set(key, password);
        return Promise.resolve();
      },
      deleteCredential: () => (state.up ? Promise.resolve(data.delete(key)) : down()),
    };
  };
  return { factory, data, state };
}

describe('KeyringSecretStore when the backend goes away', () => {
  it.each(['reject', 'throw-on-construct'] as const)(
    'switches to session storage visibly (%s)',
    async (mode) => {
      const keyring = switchableKeyring(mode);
      const store = new KeyringSecretStore(keyring.factory, 'svc');
      const changes: PersistenceChange[] = [];
      store.onPersistenceChange((change) => changes.push(change));
      await store.set('stored-before', 'one');
      expect(store.persistence).toBe('keyring');

      keyring.state.up = false;
      await store.set('provider:openai', 'sk-two');
      expect(store.persistence).toBe('session');
      expect(store.sessionReason).toMatch(/became unavailable.*session only/);
      expect(changes).toEqual([{ persistence: 'session', sessionReason: store.sessionReason }]);
      expect(await store.get('provider:openai')).toBe('sk-two');
      expect(keyring.data.has('svc/provider:openai')).toBe(false);

      // A secret that may still be in the keyring is inaccessible, not absent.
      await expect(store.get('stored-before')).rejects.toBeInstanceOf(SecretInaccessibleError);
      await expect(store.has('stored-before')).rejects.toBeInstanceOf(SecretInaccessibleError);
      await expect(store.delete('stored-before')).rejects.toBeInstanceOf(SecretInaccessibleError);
      expect(await store.delete('provider:openai')).toBe(true);
      // The transition is reported once.
      await store.set('another', 'x');
      expect(changes).toHaveLength(1);
    },
  );

  it('reports a read failure as inaccessible and degrades', async () => {
    const keyring = switchableKeyring();
    const store = new KeyringSecretStore(keyring.factory);
    const listener = vi.fn();
    const unsubscribe = store.onPersistenceChange(listener);
    keyring.state.up = false;
    const read = store.get('cred:login');
    await expect(read).rejects.toBeInstanceOf(SecretInaccessibleError);
    await expect(read).rejects.toThrow(/not accessible/);
    expect(store.persistence).toBe('session');
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('keeps absence distinct from inaccessibility while the backend is up', async () => {
    const keyring = switchableKeyring();
    const store = new KeyringSecretStore(keyring.factory);
    expect(await store.get('missing')).toBeNull();
    expect(await store.has('missing')).toBe(false);
    expect(await store.delete('missing')).toBe(false);
    expect(store.persistence).toBe('keyring');
  });

  it('does not degrade on caller errors such as ambiguous entries', async () => {
    const factory: KeyringEntryFactory = () => ({
      getPassword: () => Promise.reject(new Error('Entry is matched by 2 credentials: Ambiguous')),
      setPassword: () => Promise.reject(new Error('Attribute too long')),
      deleteCredential: () => Promise.resolve(false),
    });
    const store = new KeyringSecretStore(factory);
    await expect(store.get('k')).rejects.toThrow(/Ambiguous/);
    await expect(store.set('k', 'v')).rejects.toThrow(/too long/);
    expect(store.persistence).toBe('keyring');
  });
});
