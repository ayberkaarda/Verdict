// Un-mocked native keyring test for Linux CI: the Secret Service is made unreachable (the session
// bus address points nowhere) while the kernel keyring (keyutils) is available. The store must
// report session-only persistence and must not write to keyutils.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSecretStore } from '@verdict/core';

const onLinux = process.platform === 'linux';

describe.runIf(onLinux)('createSecretStore on Linux without a Secret Service', () => {
  const service = `verdict-ci-${randomUUID()}`;
  const savedBus = process.env['DBUS_SESSION_BUS_ADDRESS'];

  beforeAll(() => {
    process.env['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=/nonexistent/verdict-test-bus';
  });

  afterAll(() => {
    if (savedBus === undefined) delete process.env['DBUS_SESSION_BUS_ADDRESS'];
    else process.env['DBUS_SESSION_BUS_ADDRESS'] = savedBus;
  });

  it('keyutils is present on this machine', async () => {
    const { AsyncEntry } = await import('@napi-rs/keyring');
    const entry = new AsyncEntry(service, 'keyutils-check', { linux: { store: 'keyutils' } });
    await entry.setPassword('present');
    expect(await entry.getPassword()).toBe('present');
    expect(await entry.deleteCredential()).toBe(true);
  });

  it('falls back to session storage and never touches keyutils', async () => {
    const store = await createSecretStore({ service });
    expect(store.persistence).toBe('session');
    expect(store.sessionReason).toMatch(/Secret Service/);
    await store.set('provider:anthropic', 'sk-ant-secret');
    expect(await store.get('provider:anthropic')).toBe('sk-ant-secret');

    const { AsyncEntry } = await import('@napi-rs/keyring');
    const kernel = new AsyncEntry(service, 'provider:anthropic', { linux: { store: 'keyutils' } });
    expect(await kernel.getPassword()).toBeNull();
  }, 15_000);
});
