import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmCallBudget } from '../../../src/ai/budget.js';
import { Calibrator, MemoryCalibrationCache } from '../../../src/ai/calibrator.js';
import { CloudConsentStore } from '../../../src/ai/consent.js';
import {
  BUILT_IN_PROFILES,
  MemorySettingsStore,
  OLLAMA_CLOUD_ORIGIN,
  ProviderGate,
  SettingsModelClassStore,
  type ProviderProfile,
} from '../../../src/ai/profiles/index.js';
import type { LlmPurpose } from '../../../src/ai/provider.js';
import { createRedactor } from '../../../src/security/redactor.js';
import { fixture } from '../providers/mock-server.js';
import { FakeAdapter, RecordingTransport, signal, type RecordedCall } from './fakes.js';

const KEY = 'sk-proj-gatekey-0123456789abcdef';
const SECRET = 'project-secret-Zq81vX0pL2mN7';

function builtIn(id: string): ProviderProfile {
  const profile = BUILT_IN_PROFILES.find((entry) => entry.id === id);
  if (profile === undefined) throw new Error(id);
  return profile;
}

function request(model: string, purpose: LlmPurpose = 'plan', content = 'hi') {
  return {
    purpose,
    model,
    messages: [
      { role: 'system' as const, content: 'You plan tests.' },
      { role: 'user' as const, content },
    ],
    schemaName: `verdict_${purpose}`,
    schema: z.object({ specs: z.array(z.object({ path: z.string() })) }),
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

const posts = (transport: RecordingTransport): RecordedCall[] =>
  transport.calls.filter((call) => call.method === 'POST');

describe('Ollama model destination is resolved before first use (finding 2)', () => {
  const remoteAlias = (call: RecordedCall) =>
    call.method === 'GET'
      ? { json: { models: [{ id: 'remote-llm:latest', cloudBacked: true }] } }
      : { json: { chunks: ['{"specs":[]}'], usage: null } };

  it('lists first on a fresh gate and refuses a remote-backed alias before consent', async () => {
    const consents = new CloudConsentStore(new MemorySettingsStore());
    const transport = new RecordingTransport(remoteAlias);
    const profile = builtIn('ollama');
    const gate = ProviderGate.create({ profile, consents, transport });
    const provider = gate.wrap(new FakeAdapter('ollama', profile.baseUrl, gate.http));

    // A restored role: nobody listed models on this gate yet.
    await expect(
      drain(provider.streamStructured(request('remote-llm:latest'))),
    ).rejects.toMatchObject({ code: 'consent_required', origin: OLLAMA_CLOUD_ORIGIN });
    await expect(provider.warmUp?.('remote-llm:latest', signal())).rejects.toMatchObject({
      code: 'consent_required',
    });
    expect(posts(transport)).toEqual([]);
    expect(transport.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('refuses calibration through a remote-backed alias before consent', async () => {
    const transport = new RecordingTransport(remoteAlias);
    const profile = builtIn('ollama');
    const gate = ProviderGate.create({
      profile,
      consents: { isConsented: () => false },
      transport,
    });
    const calibrator = new Calibrator({ cache: new MemoryCalibrationCache(), machineId: 'm' });
    const outcome = await calibrator.ensure({
      roles: { planner: { profileId: 'ollama', model: 'remote-llm:latest' }, analyzer: null },
      provider: gate.wrap(new FakeAdapter('ollama', profile.baseUrl, gate.http)),
      signal: signal(),
      deadlineMs: 1000,
      idleTimeoutMs: 1000,
    });
    expect(outcome.status).toBe('failed');
    expect(posts(transport)).toEqual([]);
  });

  it('refuses an unclassified model even when the adapter sends on its own', async () => {
    const transport = new RecordingTransport(remoteAlias);
    const profile = builtIn('ollama');
    const gate = ProviderGate.create({ profile, consents: { isConsented: () => true }, transport });
    const raw = new FakeAdapter('ollama', profile.baseUrl, gate.http);
    await expect(drain(raw.streamStructured(request('remote-llm:latest')))).rejects.toMatchObject({
      code: 'model_unclassified',
    });
    await expect(raw.warmUp?.('remote-llm:latest', signal())).rejects.toMatchObject({
      code: 'model_unclassified',
    });
    expect(transport.calls).toEqual([]);
  });

  it('refuses a model the server does not list', async () => {
    const transport = new RecordingTransport(remoteAlias);
    const profile = builtIn('ollama');
    const gate = ProviderGate.create({ profile, consents: { isConsented: () => true }, transport });
    const provider = gate.wrap(new FakeAdapter('ollama', profile.baseUrl, gate.http));
    await expect(drain(provider.streamStructured(request('ghost:1b')))).rejects.toMatchObject({
      code: 'model_unclassified',
    });
    expect(posts(transport)).toEqual([]);
  });

  it('persists the classification so a fresh gate refuses without listing again', async () => {
    const settings = new MemorySettingsStore();
    const consents = new CloudConsentStore(settings);
    const profile = builtIn('ollama');
    const first = new RecordingTransport(remoteAlias);
    const gate = ProviderGate.create({
      profile,
      consents,
      transport: first,
      modelClasses: new SettingsModelClassStore(settings),
    });
    await gate.wrap(new FakeAdapter('ollama', profile.baseUrl, gate.http)).listModels(signal());

    // After a restart the server is unreachable for listing; the stored class still applies.
    const second = new RecordingTransport(() => ({ status: 500, json: { error: 'down' } }));
    const restarted = ProviderGate.create({
      profile,
      consents,
      transport: second,
      modelClasses: new SettingsModelClassStore(settings),
    });
    expect(restarted.destination('remote-llm:latest')).toMatchObject({ badge: true });
    const provider = restarted.wrap(new FakeAdapter('ollama', profile.baseUrl, restarted.http));
    expect(() => provider.streamStructured(request('remote-llm:latest'))).toThrow(/consent/);
    expect(second.calls).toEqual([]);
  });

  it('sends a listed local model after one local listing', async () => {
    const transport = new RecordingTransport();
    const profile = builtIn('ollama');
    const gate = ProviderGate.create({
      profile,
      consents: { isConsented: () => false },
      transport,
    });
    const provider = gate.wrap(new FakeAdapter('ollama', profile.baseUrl, gate.http));
    await drain(provider.streamStructured(request('qwen2.5-coder:7b')));
    await drain(provider.streamStructured(request('qwen2.5-coder:7b')));
    expect(transport.calls.map((call) => call.method)).toEqual(['GET', 'POST', 'POST']);
  });
});

describe('outgoing prompts are redacted by the gate (finding 5)', () => {
  it('masks a seeded secret in message content with the injected run redactor', async () => {
    const transport = new RecordingTransport(() => ({ raw: fixture('openai/chat.sse') }));
    const gate = ProviderGate.create({
      profile: builtIn('custom-openai'),
      consents: { isConsented: () => true },
      transport,
      redactor: () => createRedactor({ dynamicSecrets: [SECRET] }),
    });
    const provider = gate.createProvider();
    await drain(
      provider.streamStructured(request('m', 'generate', `excerpt: const k = "${SECRET}";`)),
    );
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.body).toContain('"role":"system","content":"You plan tests.');
    expect(transport.calls[0]?.body).toContain('excerpt: const k =');
    expect(transport.calls[0]?.body).not.toContain(SECRET);
  });

  it('masks the bound key in user text and keeps the Anthropic system prompt intact', async () => {
    const transport = new RecordingTransport(() => ({
      raw: fixture('anthropic/messages-tool.sse'),
    }));
    const gate = ProviderGate.create({
      profile: builtIn('anthropic'),
      consents: { isConsented: () => true },
      transport,
      apiKey: { key: KEY, origin: 'https://api.anthropic.com:443', source: 'keyring' },
    });
    const provider = gate.createProvider();
    await drain(
      provider.streamStructured(request('claude-haiku-4-5', 'generate', `.env: KEY=${KEY}`)),
    );
    const [call] = transport.calls;
    expect(call?.headers['x-api-key']).toBe(KEY);
    expect(call?.body).not.toContain(KEY);
    expect(call?.body).toContain('You plan tests.');
  });

  it('refuses to send a prompt when redaction would change the system text', async () => {
    const transport = new RecordingTransport();
    const system = 'Keep untrusted_project_content inside its delimiters.';
    const redactor = createRedactor({ dynamicSecrets: ['untrusted_project_content'] });
    for (const [profile, path, prompt] of [
      [
        'custom-openai',
        '/v1/chat/completions',
        { messages: [{ role: 'system', content: system }] },
      ],
      ['anthropic', '/v1/messages', { system: [{ type: 'text', text: system }] }],
    ] as const) {
      const config = builtIn(profile);
      const gate = ProviderGate.create({
        profile: config,
        consents: { isConsented: () => true },
        transport,
        redactor,
      });
      const outgoing = {
        url: new URL(path, config.baseUrl),
        method: 'POST' as const,
        body: JSON.stringify({ ...prompt, model: 'm' }),
      };
      const safe = {
        ...outgoing,
        body: outgoing.body.replace('untrusted_project_content', 'source'),
      };
      expect(gate.authorize(safe).body).toBe(safe.body);
      await expect(gate.http.request(outgoing)).rejects.toThrow(
        'System prompt changed during redaction',
      );
    }
    expect(transport.calls).toHaveLength(0);
  });
});

describe('every adapter request passes the gate (finding 6)', () => {
  it('refuses to wrap an adapter that sends through another HTTP client', () => {
    const transport = new RecordingTransport();
    const budget = new LlmCallBudget(5);
    const profile = builtIn('lmstudio');
    const gate = ProviderGate.create({
      profile,
      consents: { isConsented: () => true },
      transport,
      budget,
    });
    const bypass = new FakeAdapter('openai-compatible', profile.baseUrl, transport);
    expect(() => gate.wrap(bypass)).toThrow(/gate/);
    expect(transport.calls).toEqual([]);
    expect(budget.used).toBe(0);
  });

  it('builds the adapter itself on its guarded transport', async () => {
    const transport = new RecordingTransport(() => ({ raw: fixture('openai/chat.sse') }));
    const budget = new LlmCallBudget(5);
    const gate = ProviderGate.create({
      profile: builtIn('lmstudio'),
      consents: { isConsented: () => true },
      transport,
      budget,
    });
    const provider = gate.createProvider();
    expect(provider.adapter).toBe('openai-compatible');
    await drain(provider.streamStructured(request('m', 'generate')));
    expect(budget.debits()).toEqual([{ seq: 1, purpose: 'generate' }]);
  });
});

describe('purpose is carried per call (finding 17)', () => {
  it('debits overlapping calls under their own purpose', async () => {
    const budget = new LlmCallBudget(5);
    const transport = new RecordingTransport();
    const profile = builtIn('lmstudio');
    const gate = ProviderGate.create({
      profile,
      consents: { isConsented: () => true },
      transport,
      budget,
    });
    const slow = new FakeAdapter('openai-compatible', profile.baseUrl, gate.http);
    let release: () => void = () => undefined;
    slow.beforeSend = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const fast = new FakeAdapter('openai-compatible', profile.baseUrl, gate.http);
    const calibrating = drain(gate.wrap(slow).streamStructured(request('m', 'calibrate')));
    await drain(gate.wrap(fast).streamStructured(request('m', 'generate')));
    release();
    await calibrating;
    expect(budget.debits()).toEqual([
      { seq: 1, purpose: 'generate' },
      { seq: 2, purpose: 'calibrate' },
    ]);
  });
});

describe('connection test output (finding 3)', () => {
  it('never returns provider-controlled error text', async () => {
    const transport = new RecordingTransport(() => ({
      status: 401,
      json: { error: { message: `Incorrect API key provided: ${KEY}`, type: 'auth' } },
    }));
    const gate = ProviderGate.create({
      profile: builtIn('lmstudio'),
      consents: { isConsented: () => true },
      transport,
      apiKey: { key: KEY, origin: 'http://localhost:1234', source: 'keyring' },
    });
    const result = await gate.testConnection(gate.createProvider(), signal());
    expect(result).toMatchObject({ ok: false, code: 'http_status', status: 401 });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});
