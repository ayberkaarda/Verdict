import { describe, expect, it } from 'vitest';
import { createDemoProvidersBackend } from '../src/dev/demo-providers';
import {
  OLLAMA_CLOUD_ORIGIN,
  type ProviderProfile,
  type RoleBindings,
} from '../src/engine/provider-types';
import type { ProvidersBackend } from '../src/engine/providers-backend';
import { createProvidersStore } from '../src/engine/providers-store';

const OPENAI = 'https://api.openai.com';
const ANTHROPIC = 'https://api.anthropic.com';
/** Requests that would reach a provider endpoint (consent-gated for cloud origins). */
const CONTACT = new Set(['models', 'test', 'recalibrate', 'calibration.get']);

function setup(options: Parameters<typeof createDemoProvidersBackend>[0] = {}) {
  const demo = createDemoProvidersBackend({ now: Date.UTC(2026, 11, 4), ...options });
  const store = createProvidersStore(demo.backend);
  const contacted = (profileId: string) =>
    demo.calls.filter((call) => call.profileId === profileId && CONTACT.has(call.method));
  return { store, calls: demo.calls, contacted };
}

describe('providers store: cloud consent gate', () => {
  it('sends nothing to a cloud origin before consent, then runs the action after Allow', async () => {
    const { store, calls, contacted } = setup({ consented: [], noAnalyzer: true });
    await store.getState().load();
    expect(store.getState().status).toBe('ready');

    // Selecting, listing, testing and recalibrating a cloud profile all stop at the prompt.
    store.getState().select('openai');
    await store.getState().loadModels('openai');
    await store.getState().testConnection('openai');
    await store.getState().recalibrate('openai', 'gpt-4.1');
    await store.getState().assignRole('analyzer', 'openai');
    expect(contacted('openai')).toEqual([]);
    expect(store.getState().roles.analyzer).toBeNull();

    const prompt = store.getState().consentPrompt;
    expect(prompt).toMatchObject({
      origin: OPENAI,
      profileId: 'openai',
      role: 'analyzer',
      mode: 'ask',
    });

    await store.getState().grantConsent();
    const grant = calls.findIndex((call) => call.method === 'consent.grant');
    const firstContact = calls.findIndex(
      (call) => call.profileId === 'openai' && CONTACT.has(call.method),
    );
    expect(grant).toBeGreaterThanOrEqual(0);
    expect(firstContact).toBeGreaterThan(grant);
    expect(store.getState().consents[OPENAI]?.granted).toBe(true);
    expect(store.getState().roles.analyzer).toEqual({ profileId: 'openai', model: 'gpt-4.1' });
    expect(store.getState().consentPrompt).toBeNull();
  });

  it('keeps everything as it was when the user keeps it local', async () => {
    const { store, contacted } = setup({ consented: [], noAnalyzer: true });
    await store.getState().load();
    await store.getState().assignRole('analyzer', 'anthropic');
    expect(store.getState().consentPrompt?.origin).toBe(ANTHROPIC);
    store.getState().closeConsent();
    expect(store.getState().consentPrompt).toBeNull();
    expect(store.getState().roles.analyzer).toBeNull();
    expect(contacted('anthropic')).toEqual([]);
  });

  it('asks for Ollama’s cloud before a cloud-backed model on a local server is used', async () => {
    const { store } = setup();
    await store.getState().load();
    expect(store.getState().models['ollama']?.status).toBe('ready');
    await store.getState().assignRole('planner', 'ollama', 'gpt-oss:120b-cloud');
    expect(store.getState().consentPrompt).toMatchObject({
      origin: OLLAMA_CLOUD_ORIGIN,
      viaOllamaCloud: true,
      role: 'planner',
    });
    expect(store.getState().roles.planner?.model).toBe('qwen2.5-coder:14b');
    await store.getState().grantConsent();
    expect(store.getState().roles.planner).toEqual({
      profileId: 'ollama',
      model: 'gpt-oss:120b-cloud',
    });
  });

  it('forgets what it learned from an origin when its consent is revoked, and asks again', async () => {
    const { store, contacted } = setup();
    await store.getState().load();
    expect(store.getState().models['openai']?.status).toBe('ready');
    await store.getState().revokeConsent(OPENAI);
    expect(store.getState().models['openai']).toBeUndefined();
    const before = contacted('openai').length;
    await store.getState().loadModels('openai');
    expect(contacted('openai')).toHaveLength(before);
    expect(store.getState().consentPrompt?.origin).toBe(OPENAI);
  });

  it('checks loopback profiles at once without any consent', async () => {
    const { store, calls } = setup({ consented: [] });
    await store.getState().load();
    const tested = calls.filter((call) => call.method === 'test').map((call) => call.profileId);
    expect(tested.sort()).toEqual(['gateway', 'lm-studio', 'ollama']);
    expect(store.getState().consentPrompt).toBeNull();
  });
});

describe('providers store: keys and profiles', () => {
  it('never keeps an API key in renderer state', async () => {
    const { store } = setup();
    await store.getState().load();
    const key = 'sk-ant-test-0123456789abcdef';
    expect(await store.getState().setKey('anthropic', key)).toBe(true);
    const anthropic = store.getState().profiles.find((profile) => profile.id === 'anthropic');
    expect(anthropic?.keyStored).toBe(true);
    expect(JSON.stringify(store.getState())).not.toContain(key);
  });

  it('clears the key and what was learned when a custom profile moves to another origin', async () => {
    const { store } = setup();
    await store.getState().load();
    const saved = await store.getState().saveProfile({
      label: 'Hosted gateway',
      adapter: 'openai-compatible',
      baseUrl: 'https://llm.example.com/v1',
    });
    expect(saved?.locality).toBe('cloud');
    if (saved === null) {
      throw new Error('not saved');
    }
    await store.getState().setKey(saved.id, 'sk-example-0123456789');
    const moved = await store.getState().saveProfile({
      id: saved.id,
      label: saved.label,
      adapter: saved.adapter,
      baseUrl: 'https://other.example.com/v1',
    });
    expect(moved?.keyStored).toBe(false);
    expect(store.getState().consents['https://other.example.com']?.granted).toBe(false);
  });

  it('labels a custom loopback profile as a user-trusted endpoint', async () => {
    const { store } = setup();
    await store.getState().load();
    const saved = await store.getState().saveProfile({
      label: 'Proxy',
      adapter: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8080/v1',
    });
    expect(saved?.locality).toBe('user-trusted');
  });

  it('reports a backend failure on load instead of throwing', async () => {
    const demo = createDemoProvidersBackend();
    const store = createProvidersStore({
      ...demo.backend,
      list: () => Promise.reject(new Error('engine.providers.list is not available')),
    });
    await store.getState().load();
    expect(store.getState().status).toBe('error');
    expect(store.getState().error).toContain('not available');
  });
});

// A recording backend with no consent logic of its own, so these tests see only what the store
// decides to send.
function recordingBackend(profiles: ProviderProfile[], roles: RoleBindings) {
  const calls: { method: string; args: unknown[] }[] = [];
  const granted = new Set<string>();
  const record = (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
  };
  const backend: ProvidersBackend = {
    list: () => (record('list'), Promise.resolve(profiles)),
    save: () => Promise.reject(new Error('not used')),
    setKey: (profileId, key, origin) => {
      record('setKey', profileId, key === '' ? '' : '<key>', origin);
      const entry = profiles.find((item) => item.id === profileId);
      return entry === undefined
        ? Promise.reject(new Error('unknown'))
        : Promise.resolve({ ...entry, keyStored: true });
    },
    removeKey: () => Promise.reject(new Error('not used')),
    models: (profileId) => {
      record('models', profileId);
      return Promise.reject(new Error('Ollama is not running'));
    },
    test: (profileId) => {
      record('test', profileId);
      return Promise.resolve({ ok: false, message: 'not running' });
    },
    getRoles: () => Promise.resolve(roles),
    setRoles: (next) => (record('setRoles', next), Promise.resolve(next)),
    consentStatus: (origin) => Promise.resolve({ origin, granted: granted.has(origin) }),
    grantConsent: (origin) => {
      record('grant', origin);
      granted.add(origin);
      return Promise.resolve({ origin, granted: true, grantedAt: 1 });
    },
    revokeConsent: (origin) => {
      granted.delete(origin);
      return Promise.resolve({ origin, granted: false });
    },
    recalibrate: (profileId, model) => {
      record('recalibrate', profileId, model);
      return Promise.resolve({
        tokensPerSec: 40,
        estimatedTests: { quick: 9 },
        measuredAt: 1,
        estimated: false,
      });
    },
    calibration: (profileId, model) => (
      record('calibration', profileId, model),
      Promise.resolve(null)
    ),
  };
  return { backend, calls };
}

const localOllama: ProviderProfile = {
  id: 'ollama',
  label: 'Ollama (local)',
  adapter: 'ollama',
  baseUrl: 'http://localhost:11434',
  locality: 'local',
  keyStored: false,
  builtIn: true,
};

describe('providers store: cloud-backed model names', () => {
  it('classifies a saved -cloud model by its name when the model list is unavailable', async () => {
    const { backend, calls } = recordingBackend([localOllama], {
      planner: { profileId: 'ollama', model: 'gpt-oss:120b-cloud' },
      analyzer: null,
    });
    const store = createProvidersStore(backend);
    await store.getState().load();
    expect(store.getState().models['ollama']?.status).toBe('error');
    expect(store.getState().mayContact('ollama', 'gpt-oss:120b-cloud')).toBe(false);
    expect(store.getState().mayContact('ollama', 'qwen2.5-coder:7b')).toBe(true);

    await store.getState().recalibrate('ollama', 'gpt-oss:120b-cloud');
    expect(calls.filter((call) => call.method === 'recalibrate')).toEqual([]);
    expect(calls.filter((call) => call.method === 'calibration')).toEqual([]);
    expect(store.getState().consentPrompt).toMatchObject({
      origin: OLLAMA_CLOUD_ORIGIN,
      viaOllamaCloud: true,
    });
    await store.getState().grantConsent();
    expect(calls.filter((call) => call.method === 'recalibrate')).toHaveLength(1);
  });

  it('asks for both origins, one after the other, for a cloud model on a cloud Ollama endpoint', async () => {
    const remote: ProviderProfile = {
      ...localOllama,
      id: 'remote-ollama',
      label: 'Remote Ollama',
      baseUrl: 'https://ollama.internal.example',
      locality: 'cloud',
      builtIn: false,
    };
    const { backend, calls } = recordingBackend([remote], { planner: null, analyzer: null });
    const store = createProvidersStore(backend);
    await store.getState().load();
    await store.getState().recalibrate('remote-ollama', 'gpt-oss:120b-cloud');
    expect(store.getState().consentPrompt?.origin).toBe('https://ollama.internal.example');
    await store.getState().grantConsent();
    // The endpoint is allowed now; the model still needs Ollama's cloud.
    expect(calls.filter((call) => call.method === 'recalibrate')).toEqual([]);
    expect(store.getState().consentPrompt?.origin).toBe(OLLAMA_CLOUD_ORIGIN);
    await store.getState().grantConsent();
    expect(calls.filter((call) => call.method === 'recalibrate')).toHaveLength(1);
    expect(calls.filter((call) => call.method === 'grant').map((call) => call.args[0])).toEqual([
      'https://ollama.internal.example',
      OLLAMA_CLOUD_ORIGIN,
    ]);
  });

  it('opens the Ollama cloud consent for review from the local profile', async () => {
    const { backend } = recordingBackend([localOllama], { planner: null, analyzer: null });
    const store = createProvidersStore(backend);
    await store.getState().load();
    store.getState().reviewConsent('ollama', OLLAMA_CLOUD_ORIGIN);
    expect(store.getState().consentPrompt).toMatchObject({
      origin: OLLAMA_CLOUD_ORIGIN,
      mode: 'ask',
      viaOllamaCloud: true,
    });
    await store.getState().grantConsent();
    store.getState().reviewConsent('ollama', OLLAMA_CLOUD_ORIGIN);
    expect(store.getState().consentPrompt).toMatchObject({ mode: 'review' });
    await store.getState().revokeConsent(OLLAMA_CLOUD_ORIGIN);
    expect(store.getState().consents[OLLAMA_CLOUD_ORIGIN]?.granted).toBe(false);
  });

  it('sends the origin the key form showed along with the key', async () => {
    const cloud: ProviderProfile = {
      id: 'vendor',
      label: 'Vendor',
      adapter: 'openai-compatible',
      baseUrl: 'https://llm.vendor.example/v1',
      locality: 'cloud',
      keyStored: false,
      builtIn: false,
    };
    const { backend, calls } = recordingBackend([cloud], { planner: null, analyzer: null });
    const store = createProvidersStore(backend);
    await store.getState().load();
    await store.getState().setKey('vendor', 'sk-vendor-0123456789', 'https://llm.vendor.example');
    expect(calls.find((call) => call.method === 'setKey')?.args).toEqual([
      'vendor',
      '<key>',
      'https://llm.vendor.example',
    ]);
  });
});
