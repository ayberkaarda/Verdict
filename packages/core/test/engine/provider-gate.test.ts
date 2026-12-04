import { contract, dispatchRequest } from '@verdict/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MODEL_CLASSES_SETTINGS_KEY } from '../../src/ai/profiles/model-classes.js';
import { LlmCallBudget } from '../../src/ai/budget.js';
import { DbSettingsStore, ProviderProfileStore } from '../../src/ai/profiles/index.js';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import {
  createEngineHandlers,
  createEngineRunStages,
  type EngineHandlers,
} from '../../src/engine/handlers.js';
import { InMemorySecretStore } from '../../src/secrets/secret-store.js';
import { RecordingHttp } from './fake-http.js';

// ProviderService builds every adapter inside its gate: Ollama classifications persist across
// engine restarts, and a Settings recalibration is one inference request at most.

const OPENAI = 'https://api.openai.com';
const ALIAS = 'team-model:latest';

let db: DatabaseService;
let secrets: InMemorySecretStore;
let http: RecordingHttp;
let nextId = 1;

function engine(): EngineHandlers {
  let tick = 0;
  return createEngineHandlers({
    db,
    now: () => Date.UTC(2026, 11, 4),
    providers: {
      secrets,
      transport: http.factory,
      machineId: 'test-machine',
      monotonic: () => (tick += 50),
    },
  });
}

async function call(handlers: EngineHandlers, method: string, params: unknown): Promise<unknown> {
  const response = await dispatchRequest(contract, handlers, {
    jsonrpc: '2.0',
    id: (nextId += 1),
    method,
    params,
  });
  if ('error' in response) throw new Error(`${method}: ${response.error.message}`);
  return response.result;
}

beforeEach(() => {
  db = createDatabase({ filePath: ':memory:' });
  secrets = new InMemorySecretStore('No keyring in tests');
  http = new RecordingHttp();
  // The local server lists a remote-backed alias whose name says nothing about the cloud.
  http.handler = (request) =>
    request.method === 'GET' && request.url.endsWith('/api/tags')
      ? {
          text: JSON.stringify({
            models: [
              { name: 'qwen2.5-coder:7b' },
              { name: ALIAS, remote_host: 'https://ollama.com:443' },
            ],
          }),
        }
      : undefined;
});

afterEach(() => {
  db.close();
});

describe('ProviderService: model classes', () => {
  it('persists where Ollama models run, so a restarted engine still asks for consent', async () => {
    const first = engine();
    expect(await call(first, 'engine.providers.models', { profileId: 'ollama' })).toEqual({
      models: [
        { id: 'qwen2.5-coder:7b', cloudBacked: false },
        { id: ALIAS, cloudBacked: true },
      ],
    });
    expect(new DbSettingsStore(db).read(MODEL_CLASSES_SETTINGS_KEY)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ profileId: 'ollama', model: ALIAS, cloudBacked: true }),
      ]),
    );

    const restarted = engine();
    const listed = http.requests.length;
    await expect(
      call(restarted, 'engine.providers.roles.set', {
        planner: { profileId: 'ollama', model: ALIAS },
        analyzer: null,
      }),
    ).rejects.toThrow();
    await expect(
      call(restarted, 'engine.providers.recalibrate', { profileId: 'ollama', model: ALIAS }),
    ).rejects.toThrow();
    expect(http.requests.length).toBe(listed);
    expect(await call(restarted, 'engine.providers.roles.get', {})).toEqual({
      planner: null,
      analyzer: null,
    });
  });
});

describe('ProviderService: recalibration allowance', () => {
  it('sends a single inference request even when the server asks for a fallback', async () => {
    const handlers = engine();
    await call(handlers, 'engine.providers.consent.grant', { origin: OPENAI });
    http.handler = (request) =>
      request.method === 'POST'
        ? {
            status: 400,
            text: JSON.stringify({
              error: {
                message: 'Unrecognized request argument supplied: stream_options',
                param: 'stream_options',
              },
            }),
          }
        : undefined;
    await expect(
      call(handlers, 'engine.providers.recalibrate', { profileId: 'openai', model: 'gpt-4.1' }),
    ).rejects.toThrow();
    expect(http.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  });
});

describe('ProviderService: one classification store for Settings and runs', () => {
  it('turns a run role cloud once Settings learns its alias moved to the cloud', async () => {
    const handlers = engine();
    http.handler = (request) =>
      request.method === 'GET' && request.url.endsWith('/api/tags')
        ? { text: JSON.stringify({ models: [{ name: ALIAS }] }) }
        : undefined;
    await call(handlers, 'engine.providers.models', { profileId: 'ollama' });
    await call(handlers, 'engine.providers.roles.set', {
      planner: { profileId: 'ollama', model: ALIAS },
      analyzer: null,
    });
    const local = await createEngineRunStages({
      db,
      secrets: () => Promise.resolve(secrets),
    }).llm?.open({ budget: new LlmCallBudget(5), onSecret: () => undefined });
    expect(local?.status).toBe('ready');

    // The same alias is now served from Ollama's cloud.
    http.handler = (request) =>
      request.method === 'GET' && request.url.endsWith('/api/tags')
        ? {
            text: JSON.stringify({
              models: [{ name: ALIAS, remote_host: 'https://ollama.com:443' }],
            }),
          }
        : undefined;
    await call(handlers, 'engine.providers.models', { profileId: 'ollama' });
    const before = http.requests.length;
    const stage = createEngineRunStages({ db, secrets: () => Promise.resolve(secrets) }).llm;
    const session = await stage?.open({ budget: new LlmCallBudget(5), onSecret: () => undefined });
    expect(session?.status).toBe('unavailable');
    expect(session?.roles[0]).toMatchObject({ model: ALIAS, cloud: true });
    expect(stage?.missingConsents()).toEqual(['https://ollama.com:443']);
    expect(http.requests.length).toBe(before);
  });
});

describe('ProviderService: base URLs', () => {
  it('refuses a query, a fragment or credentials and keeps origin plus path prefix', async () => {
    const handlers = engine();
    for (const baseUrl of [
      'http://localhost:4000/v1?route=/chat/completions',
      'http://localhost:4000/v1#chat/completions',
      'http://user:secret@localhost:4000/v1',
      'http://localhost:4000/v1?',
    ]) {
      await expect(
        call(handlers, 'engine.providers.save', {
          label: 'Proxy',
          adapter: 'openai-compatible',
          baseUrl,
        }),
      ).rejects.toThrow();
    }
    expect(new DbSettingsStore(db).read('ai.providerProfiles')).toBeUndefined();
    const saved = (await call(handlers, 'engine.providers.save', {
      label: 'Proxy',
      adapter: 'openai-compatible',
      baseUrl: ' http://LOCALHOST:4000/v1/ ',
    })) as { baseUrl: string };
    expect(saved.baseUrl).toBe('http://localhost:4000/v1');
  });

  it('sends nothing for a stored profile whose base URL has a query', async () => {
    const stored = new ProviderProfileStore(new DbSettingsStore(db), secrets).addCustom({
      label: 'Old proxy',
      adapter: 'openai-compatible',
      baseUrl: 'http://localhost:4000/v1?x=/chat/completions',
    });
    const handlers = engine();
    await expect(
      call(handlers, 'engine.providers.models', { profileId: stored.id }),
    ).rejects.toThrow();
    expect(await call(handlers, 'engine.providers.test', { profileId: stored.id })).toMatchObject({
      ok: false,
    });
    await expect(
      call(handlers, 'engine.providers.recalibrate', { profileId: stored.id, model: 'm' }),
    ).rejects.toThrow();
    expect(http.requests).toEqual([]);
  });
});

describe('ProviderService: model ids', () => {
  const KEY = 'sk-proj-Echoed-Key-0a9b8c7d6e5f4321';
  const PASSWORD = 'Seeded-Password-77aa31';

  it('drops a listed model id that carries a loaded key', async () => {
    const handlers = engine();
    await call(handlers, 'engine.providers.setKey', { profileId: 'openai', key: KEY });
    await call(handlers, 'engine.providers.consent.grant', { origin: OPENAI });
    http.handler = (request) =>
      request.method === 'GET' && request.url.endsWith('/models')
        ? {
            text: JSON.stringify({
              data: [{ id: 'gpt-4.1' }, { id: `proxy/${KEY}` }],
              has_more: false,
            }),
          }
        : undefined;
    const response = await dispatchRequest(contract, handlers, {
      jsonrpc: '2.0',
      id: 1,
      method: 'engine.providers.models',
      params: { profileId: 'openai' },
    });
    expect(response).toMatchObject({ result: { models: [{ id: 'gpt-4.1', cloudBacked: false }] } });
    expect(JSON.stringify(response)).not.toContain(KEY);
    expect(
      await call(handlers, 'engine.providers.test', {
        profileId: 'openai',
        model: `proxy/${KEY}`,
      }),
    ).toMatchObject({ ok: true, modelAvailable: false });
  });

  it('never stores a classification for an id that carries a test credential', async () => {
    const handlers = engine();
    await call(handlers, 'engine.auth.credentials.set', {
      username: 'tester',
      password: PASSWORD,
    });
    http.handler = (request) =>
      request.method === 'GET' && request.url.endsWith('/api/tags')
        ? { text: JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }, { name: PASSWORD }] }) }
        : undefined;
    const listed = await call(handlers, 'engine.providers.models', { profileId: 'ollama' });
    expect(JSON.stringify(listed)).not.toContain(PASSWORD);
    expect(JSON.stringify(new DbSettingsStore(db).read(MODEL_CLASSES_SETTINGS_KEY))).not.toContain(
      PASSWORD,
    );
  });
});
