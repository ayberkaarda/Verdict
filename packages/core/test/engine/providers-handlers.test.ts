import { contract, dispatchRequest, type JsonRpcResponse } from '@verdict/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbSettingsStore, ProviderProfileStore } from '../../src/ai/profiles/index.js';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { settings } from '../../src/db/schema.js';
import { createEngineHandlers, type EngineHandlers } from '../../src/engine/handlers.js';
import { InMemorySecretStore } from '../../src/secrets/secret-store.js';
import { RecordingHttp } from './fake-http.js';

// The provider methods as a front end reaches them: JSON-RPC requests through `dispatchRequest`
// with the shared contract, answered by the core handlers over a recording fake HTTP layer. The
// serialized responses are what crosses the engine protocol to the renderer.

const KEY = 'sk-proj-Seeded-Key-6f1d0c9a7b3e5521';
const OTHER_KEY = 'sk-ant-Seeded-Key-2a4c6e8f0b1d3579';
const OPENAI = 'https://api.openai.com';
const OLLAMA_CLOUD = 'https://ollama.com';

let db: DatabaseService;
let secrets: InMemorySecretStore;
let http: RecordingHttp;
let handlers: EngineHandlers;
let clock: number;
let ids: number;
const wire: string[] = [];

beforeEach(() => {
  db = createDatabase({ filePath: ':memory:' });
  secrets = new InMemorySecretStore('No keyring in tests');
  http = new RecordingHttp();
  clock = Date.UTC(2026, 11, 4);
  ids = 0;
  wire.length = 0;
  let tick = 0;
  handlers = createEngineHandlers({
    db,
    now: () => clock,
    providers: {
      secrets,
      transport: http.factory,
      machineId: 'test-machine',
      monotonic: () => (tick += 50),
      newId: () => `id${String((ids += 1))}`,
    },
  });
});

afterEach(() => {
  db.close();
});

let nextId = 1;

/** Sends one JSON-RPC request; returns the result, or throws with the protocol error. */
async function call(method: string, params: unknown): Promise<unknown> {
  const response: JsonRpcResponse = await dispatchRequest(contract, handlers, {
    jsonrpc: '2.0',
    id: (nextId += 1),
    method,
    params,
  });
  // Exactly what the engine writes to the shell.
  wire.push(JSON.stringify(response));
  if ('error' in response) throw new Error(`${method}: ${response.error.message}`);
  return response.result;
}

/** The stored profiles as the vault sees them (key references only, never keys). */
function storedProfiles(): ProviderProfileStore {
  return new ProviderProfileStore(new DbSettingsStore(db), secrets);
}

function settingsDump(): string {
  return JSON.stringify(db.db.select().from(settings).all());
}

interface Profile {
  id: string;
  baseUrl: string;
  keyStored: boolean;
  locality: string;
  keyStorage?: string;
}

async function profile(id: string): Promise<Profile> {
  const { profiles } = (await call('engine.providers.list', {})) as { profiles: Profile[] };
  const found = profiles.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(id);
  return found;
}

describe('engine.providers: profiles', () => {
  it('lists the built-in profiles with locality and key state, never a key field', async () => {
    const { profiles } = (await call('engine.providers.list', {})) as {
      profiles: Record<string, unknown>[];
    };
    expect(profiles.map((entry) => entry['id'])).toEqual([
      'ollama',
      'lmstudio',
      'openai',
      'anthropic',
      'gemini',
      'groq',
      'openrouter',
      'custom-openai',
    ]);
    expect(profiles[0]).toEqual({
      id: 'ollama',
      label: 'Ollama (local)',
      adapter: 'ollama',
      baseUrl: 'http://localhost:11434',
      locality: 'local',
      keyStored: false,
      builtIn: true,
      keyStorage: 'session',
    });
    expect(profiles.find((entry) => entry['id'] === 'openai')?.['locality']).toBe('cloud');
    expect(profiles.find((entry) => entry['id'] === 'custom-openai')?.['locality']).toBe(
      'user-trusted',
    );
    for (const entry of profiles) {
      expect(Object.keys(entry).sort()).toEqual([
        'adapter',
        'baseUrl',
        'builtIn',
        'id',
        'keyStorage',
        'keyStored',
        'label',
        'locality',
      ]);
    }
  });

  it('adds a custom profile, keeps its default model, and refuses plain http off the machine', async () => {
    const saved = (await call('engine.providers.save', {
      label: 'Gateway',
      adapter: 'openai-compatible',
      baseUrl: 'http://localhost:4000/v1',
      defaultModel: 'qwen',
    })) as Profile & { defaultModel?: string };
    expect(saved).toMatchObject({
      id: 'custom-id1',
      locality: 'user-trusted',
      defaultModel: 'qwen',
    });
    await expect(
      call('engine.providers.save', {
        label: 'LAN',
        adapter: 'openai-compatible',
        baseUrl: 'http://192.168.1.20:8000/v1',
      }),
    ).rejects.toThrow(/Internal error/);
    await expect(
      call('engine.providers.save', {
        id: 'custom-id1',
        label: 'Gateway',
        adapter: 'anthropic',
        baseUrl: 'http://localhost:4000/v1',
      }),
    ).rejects.toThrow();
    expect(http.requests).toEqual([]);
  });
});

describe('engine.providers: consent first', () => {
  it('sends nothing to a cloud origin before consent: models, test, recalibrate, roles', async () => {
    await call('engine.providers.setKey', { profileId: 'openai', key: KEY });

    await expect(call('engine.providers.models', { profileId: 'openai' })).rejects.toThrow();
    expect(await call('engine.providers.test', { profileId: 'openai', model: 'gpt-4.1' })).toEqual({
      ok: false,
      message: `Cloud provider consent is required for ${OPENAI}.`,
    });
    await expect(
      call('engine.providers.recalibrate', { profileId: 'openai', model: 'gpt-4.1' }),
    ).rejects.toThrow();
    await expect(
      call('engine.providers.roles.set', {
        planner: null,
        analyzer: { profileId: 'openai', model: 'gpt-4.1' },
      }),
    ).rejects.toThrow();
    expect(await call('engine.providers.roles.get', {})).toEqual({ planner: null, analyzer: null });
    expect(http.requests).toEqual([]);
    expect(http.endpoints).toEqual([]);

    expect(await call('engine.providers.consent.status', { origin: OPENAI })).toEqual({
      origin: OPENAI,
      granted: false,
    });
    expect(await call('engine.providers.consent.grant', { origin: OPENAI })).toEqual({
      origin: OPENAI,
      granted: true,
      grantedAt: clock,
    });

    expect(await call('engine.providers.models', { profileId: 'openai' })).toEqual({
      models: [
        { id: 'gpt-4.1', cloudBacked: false },
        { id: 'claude-sonnet-4-5', cloudBacked: false },
      ],
    });
    expect(http.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'GET https://api.openai.com/v1/models',
    ]);
    expect(http.requests[0]?.headers['authorization']).toBe(`Bearer ${KEY}`);
    expect(
      await call('engine.providers.roles.set', {
        planner: null,
        analyzer: { profileId: 'openai', model: 'gpt-4.1' },
      }),
    ).toEqual({ planner: null, analyzer: { profileId: 'openai', model: 'gpt-4.1' } });
  });

  it('stops every request to an origin once its consent is revoked', async () => {
    await call('engine.providers.consent.grant', { origin: OPENAI });
    await call('engine.providers.roles.set', {
      planner: null,
      analyzer: { profileId: 'openai', model: 'gpt-4.1' },
    });
    expect(await call('engine.providers.consent.revoke', { origin: OPENAI })).toEqual({
      origin: OPENAI,
      granted: false,
    });
    const before = http.requests.length;
    await expect(call('engine.providers.models', { profileId: 'openai' })).rejects.toThrow();
    expect(await call('engine.providers.test', { profileId: 'openai' })).toMatchObject({
      ok: false,
    });
    expect(http.requests.length).toBe(before);
    // An unchanged role on the revoked origin does not block changing the other role.
    expect(
      await call('engine.providers.roles.set', {
        planner: { profileId: 'ollama', model: 'qwen2.5-coder:7b' },
        analyzer: { profileId: 'openai', model: 'gpt-4.1' },
      }),
    ).toMatchObject({ planner: { profileId: 'ollama' } });
  });

  it('asks for Ollama’s cloud before a cloud-backed model on the local server', async () => {
    // Loopback listing needs no consent.
    expect(await call('engine.providers.models', { profileId: 'ollama' })).toEqual({
      models: [
        { id: 'qwen2.5-coder:7b', cloudBacked: false },
        { id: 'gpt-oss:120b-cloud', cloudBacked: true },
      ],
    });
    const listed = http.requests.length;
    await expect(
      call('engine.providers.roles.set', {
        planner: { profileId: 'ollama', model: 'gpt-oss:120b-cloud' },
        analyzer: null,
      }),
    ).rejects.toThrow();
    await expect(
      call('engine.providers.recalibrate', { profileId: 'ollama', model: 'gpt-oss:120b-cloud' }),
    ).rejects.toThrow();
    expect(http.requests.length).toBe(listed);

    expect(await call('engine.providers.consent.grant', { origin: OLLAMA_CLOUD })).toMatchObject({
      origin: OLLAMA_CLOUD,
      granted: true,
    });
    expect(
      await call('engine.providers.roles.set', {
        planner: { profileId: 'ollama', model: 'gpt-oss:120b-cloud' },
        analyzer: null,
      }),
    ).toEqual({ planner: { profileId: 'ollama', model: 'gpt-oss:120b-cloud' }, analyzer: null });
  });

  it('refuses consent for a plain-http origin', async () => {
    await expect(
      call('engine.providers.consent.grant', { origin: 'http://api.example.com' }),
    ).rejects.toThrow();
    expect(
      await call('engine.providers.consent.status', { origin: 'http://api.example.com' }),
    ).toEqual({ origin: 'http://api.example.com', granted: false });
  });
});

describe('engine.providers: keys', () => {
  it('never returns a key and binds it to the profile origin only', async () => {
    const stored = (await call('engine.providers.setKey', {
      profileId: 'openai',
      key: KEY,
    })) as Profile;
    expect(stored).toMatchObject({ id: 'openai', keyStored: true, keyStorage: 'session' });
    await call('engine.providers.consent.grant', { origin: OPENAI });
    await call('engine.providers.models', { profileId: 'openai' });
    await call('engine.providers.test', { profileId: 'openai', model: 'gpt-4.1' });
    await call('engine.providers.list', {});

    // A local profile's requests carry no key.
    await call('engine.providers.models', { profileId: 'ollama' });
    for (const request of http.requests) {
      const auth = request.headers['authorization'];
      if (request.origin === OPENAI) expect(auth).toBe(`Bearer ${KEY}`);
      else expect(auth).toBeUndefined();
    }
    expect(http.dump().split(KEY).length - 1).toBe(
      http.requests.filter((request) => request.origin === OPENAI).length,
    );
    // Not in any response, success or error, and not in `settings`.
    expect(wire.join('\n')).not.toContain(KEY);
    expect(settingsDump()).not.toContain(KEY);

    // The entry the vault really wrote: origin-hashed and nonce-suffixed.
    const account = storedProfiles().get('openai')?.apiKeyRef?.ref;
    expect(account).toMatch(/^provider-api-key:openai:.+:.+$/);
    expect(await secrets.get(account ?? '')).toContain(KEY);
    expect(
      (await call('engine.providers.removeKey', { profileId: 'openai' })) as Profile,
    ).toMatchObject({ keyStored: false });
    expect(await secrets.has(account ?? '')).toBe(false);
    expect(storedProfiles().get('openai')?.apiKeyRef).toBeNull();
  });

  it('masks a key the provider echoes in an error before it reaches the front end', async () => {
    await call('engine.providers.setKey', { profileId: 'openai', key: KEY });
    await call('engine.providers.consent.grant', { origin: OPENAI });
    http.handler = (request) =>
      request.method === 'GET'
        ? { status: 401, text: JSON.stringify({ error: { message: `Incorrect API key: ${KEY}` } }) }
        : undefined;
    const result = (await call('engine.providers.test', { profileId: 'openai' })) as {
      ok: boolean;
      message: string;
    };
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(KEY);
    await expect(call('engine.providers.models', { profileId: 'openai' })).rejects.toThrow();
    expect(wire.join('\n')).not.toContain(KEY);
  });

  it('clears the key binding when the base URL moves to another origin', async () => {
    const custom = (await call('engine.providers.save', {
      label: 'Vendor',
      adapter: 'openai-compatible',
      baseUrl: 'https://llm.vendor.test/v1',
    })) as Profile;
    expect(custom.locality).toBe('cloud');
    await call('engine.providers.setKey', { profileId: custom.id, key: OTHER_KEY });
    await call('engine.providers.consent.grant', { origin: 'https://llm.vendor.test' });
    await call('engine.providers.consent.grant', { origin: 'https://elsewhere.test' });
    await call('engine.providers.models', { profileId: custom.id });
    expect(http.requests.at(-1)?.headers['authorization']).toBe(`Bearer ${OTHER_KEY}`);

    // The same origin with another path keeps the key.
    expect(
      (await call('engine.providers.save', {
        id: custom.id,
        label: 'Vendor',
        adapter: 'openai-compatible',
        baseUrl: 'https://llm.vendor.test/v2',
      })) as Profile,
    ).toMatchObject({ keyStored: true });

    const moved = (await call('engine.providers.save', {
      id: custom.id,
      label: 'Vendor',
      adapter: 'openai-compatible',
      baseUrl: 'https://elsewhere.test/v1',
    })) as Profile;
    expect(moved).toMatchObject({ keyStored: false, baseUrl: 'https://elsewhere.test/v1' });
    expect(await secrets.has(`provider-api-key:${custom.id}`)).toBe(false);

    const before = http.requests.length;
    await call('engine.providers.models', { profileId: custom.id });
    const sent = http.requests.slice(before);
    expect(sent.map((request) => request.origin)).toEqual(['https://elsewhere.test']);
    expect(sent[0]?.headers['authorization']).toBeUndefined();
    expect(http.dump().includes(OTHER_KEY)).toBe(true);
    expect(JSON.stringify(sent)).not.toContain(OTHER_KEY);
  });

  it('refuses a key entered for an origin the profile no longer has', async () => {
    const custom = (await call('engine.providers.save', {
      label: 'Vendor',
      adapter: 'openai-compatible',
      baseUrl: 'https://llm.vendor.test/v1',
    })) as Profile;
    await expect(
      call('engine.providers.setKey', {
        profileId: custom.id,
        key: KEY,
        origin: 'https://previous.vendor.test',
      }),
    ).rejects.toThrow();
    expect((await profile(custom.id)).keyStored).toBe(false);
    expect(await secrets.has(`provider-api-key:${custom.id}`)).toBe(false);

    expect(
      (await call('engine.providers.setKey', {
        profileId: custom.id,
        key: KEY,
        origin: 'https://llm.vendor.test',
      })) as Profile,
    ).toMatchObject({ keyStored: true });
  });
});

describe('engine.providers: calibration', () => {
  it('recalibrates after consent and returns the per-mode estimate, then serves it cached', async () => {
    expect(
      await call('engine.providers.calibration.get', { profileId: 'openai', model: 'gpt-4.1' }),
    ).toBeNull();
    await call('engine.providers.consent.grant', { origin: OPENAI });
    const estimate = (await call('engine.providers.recalibrate', {
      profileId: 'openai',
      model: 'gpt-4.1',
    })) as {
      tokensPerSec: number;
      estimatedTests: Record<string, number>;
      measuredAt: number;
      estimated: boolean;
    };
    // 120 tokens over the 50 ms between first and last chunk on the fake monotonic clock.
    expect(estimate.tokensPerSec).toBeCloseTo(2400);
    expect(estimate).toMatchObject({
      estimatedTests: { quick: 25, standard: 80, deep: 200 },
      measuredAt: clock,
      estimated: false,
    });
    const inference = http.requests.filter((request) => request.method === 'POST');
    expect(inference.map((request) => request.url)).toEqual([
      'https://api.openai.com/v1/chat/completions',
    ]);
    expect(
      await call('engine.providers.calibration.get', { profileId: 'openai', model: 'gpt-4.1' }),
    ).toEqual(estimate);
  });
});

describe('engine.auth.credentials', () => {
  it('stores test credentials without ever returning them', async () => {
    expect(await call('engine.auth.credentials.get', {})).toEqual({
      stored: false,
      persistence: 'session',
      sessionReason: 'No keyring in tests',
    });
    expect(
      await call('engine.auth.credentials.set', {
        username: 'qa-user@example.test',
        password: 'Seeded-Password-91f3',
      }),
    ).toEqual({ stored: true, persistence: 'session', sessionReason: 'No keyring in tests' });
    expect(await call('engine.auth.credentials.get', {})).toMatchObject({ stored: true });
    expect(wire.join('\n')).not.toContain('Seeded-Password-91f3');
    expect(wire.join('\n')).not.toContain('qa-user@example.test');
    expect(settingsDump()).not.toContain('Seeded-Password-91f3');
    expect(await call('engine.auth.credentials.clear', {})).toMatchObject({ stored: false });
  });
});

describe('engine contract coverage', () => {
  it('answers every renderer method of the contract', () => {
    const renderer = Object.entries(contract)
      .filter(([, method]) => method.exposure === 'renderer')
      .map(([name]) => name);
    for (const name of renderer) expect(Object.keys(handlers)).toContain(name);
  });
});
