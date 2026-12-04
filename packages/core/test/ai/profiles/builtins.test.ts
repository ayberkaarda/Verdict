import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_PROFILES,
  classifyEndpoint,
  isCloudModelName,
  modelDestination,
  modelListUrl,
  OLLAMA_CLOUD_ORIGIN,
  type ProviderEndpoint,
  type ProviderProfile,
} from '../../../src/ai/profiles/index.js';

function builtIn(id: string): ProviderProfile {
  const profile = BUILT_IN_PROFILES.find((entry) => entry.id === id);
  if (profile === undefined) throw new Error(`no built-in ${id}`);
  return profile;
}

function endpointOf(
  profile: Pick<ProviderProfile, 'kind' | 'builtIn' | 'baseUrl'>,
): ProviderEndpoint {
  const result = classifyEndpoint(profile);
  if (!result.ok) throw new Error(result.message);
  return result.endpoint;
}

describe('built-in profiles', () => {
  it('ships the eight built-ins with pre-filled base URLs', () => {
    expect(
      BUILT_IN_PROFILES.map((profile) => [profile.id, profile.label, profile.baseUrl]),
    ).toEqual([
      ['ollama', 'Ollama (local)', 'http://localhost:11434'],
      ['lmstudio', 'LM Studio (local)', 'http://localhost:1234/v1'],
      ['openai', 'OpenAI', 'https://api.openai.com/v1'],
      ['anthropic', 'Anthropic', 'https://api.anthropic.com'],
      ['gemini', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai'],
      ['groq', 'Groq', 'https://api.groq.com/openai/v1'],
      ['openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1'],
      ['custom-openai', 'Custom OpenAI-compatible', 'http://localhost:8080/v1'],
    ]);
  });

  it('binds each cloud built-in environment variable to its canonical origin', () => {
    expect(builtIn('openai').apiKeyEnv).toEqual({
      name: 'OPENAI_API_KEY',
      origin: 'https://api.openai.com:443',
    });
    expect(builtIn('anthropic').apiKeyEnv?.name).toBe('ANTHROPIC_API_KEY');
    expect(builtIn('ollama').apiKeyEnv).toBeNull();
    for (const profile of BUILT_IN_PROFILES) expect(profile.apiKeyRef).toBeNull();
  });

  it('derives the model-list endpoint per adapter', () => {
    expect(modelListUrl(builtIn('ollama'))).toBe('http://localhost:11434/api/tags');
    expect(modelListUrl(builtIn('openai'))).toBe('https://api.openai.com/v1/models');
    expect(modelListUrl(builtIn('anthropic'))).toBe('https://api.anthropic.com/v1/models');
  });
});

describe('endpoint locality', () => {
  it('classifies the built-in local servers as local and loopback-only', () => {
    expect(endpointOf(builtIn('ollama'))).toEqual({
      origin: 'http://localhost:11434',
      locality: 'local',
      loopback: true,
      consentOrigin: null,
    });
    expect(endpointOf(builtIn('lmstudio')).locality).toBe('local');
  });

  it('labels custom loopback endpoints as user-trusted', () => {
    expect(endpointOf(builtIn('custom-openai')).locality).toBe('user-trusted');
    for (const baseUrl of [
      'http://127.0.0.1:4000/v1',
      'http://[::1]:4000',
      'http://gw.localhost:1',
    ]) {
      const endpoint = endpointOf({ kind: 'custom', builtIn: false, baseUrl });
      expect(endpoint.locality).toBe('user-trusted');
      expect(endpoint.consentOrigin).toBeNull();
    }
    // A built-in cloud profile pointed at a local proxy is not "local" either.
    expect(endpointOf({ ...builtIn('openai'), baseUrl: 'http://localhost:9000/v1' }).locality).toBe(
      'user-trusted',
    );
  });

  it('classifies every other https endpoint as cloud, LAN included, with consent for its exact origin', () => {
    expect(endpointOf(builtIn('openai'))).toEqual({
      origin: 'https://api.openai.com:443',
      locality: 'cloud',
      loopback: false,
      consentOrigin: 'https://api.openai.com:443',
    });
    const lan = endpointOf({
      kind: 'custom',
      builtIn: false,
      baseUrl: 'https://192.168.1.20:8443/v1',
    });
    expect(lan.locality).toBe('cloud');
    expect(lan.consentOrigin).toBe('https://192.168.1.20:8443');
  });

  it('refuses plain http to a non-loopback host, credentials and other schemes', () => {
    expect(
      classifyEndpoint({ kind: 'custom', builtIn: false, baseUrl: 'http://192.168.1.20:11434' }),
    ).toMatchObject({
      ok: false,
      reason: 'insecure_http',
    });
    expect(
      classifyEndpoint({ ...builtIn('ollama'), baseUrl: 'http://gpu-box.lan:11434' }),
    ).toMatchObject({
      ok: false,
      reason: 'insecure_http',
    });
    expect(
      classifyEndpoint({ kind: 'custom', builtIn: false, baseUrl: 'https://u:p@api.example.com' }),
    ).toMatchObject({
      ok: false,
      reason: 'credentials_in_url',
    });
    expect(
      classifyEndpoint({ kind: 'custom', builtIn: false, baseUrl: 'ftp://example.com' }),
    ).toMatchObject({
      ok: false,
      reason: 'invalid_url',
    });
    expect(
      classifyEndpoint({ kind: 'custom', builtIn: false, baseUrl: 'not a url' }),
    ).toMatchObject({
      ok: false,
      reason: 'invalid_url',
    });
  });
});

describe('model locality', () => {
  const ollama = endpointOf(builtIn('ollama'));

  it('recognises Ollama cloud model names', () => {
    expect(isCloudModelName('gpt-oss:120b-cloud')).toBe(true);
    expect(isCloudModelName('glm-4.6:cloud')).toBe(true);
    expect(isCloudModelName('qwen2.5-coder:7b')).toBe(false);
    expect(isCloudModelName('cloudy-model:7b')).toBe(false);
  });

  it('classifies a -cloud model behind loopback Ollama as cloud with the Ollama cloud consent and badge', () => {
    expect(modelDestination(ollama, 'ollama', 'gpt-oss:120b-cloud')).toEqual({
      locality: 'cloud',
      cloudModel: true,
      consentOrigins: [OLLAMA_CLOUD_ORIGIN],
      badge: true,
    });
    expect(
      modelDestination(ollama, 'ollama', { id: 'remote-model', cloudBacked: true }).locality,
    ).toBe('cloud');
    expect(modelDestination(ollama, 'ollama', 'qwen2.5-coder:7b')).toEqual({
      locality: 'local',
      cloudModel: false,
      consentOrigins: [],
      badge: false,
    });
  });

  it('applies the suffix rule only to the Ollama adapter', () => {
    const custom = endpointOf(builtIn('custom-openai'));
    expect(modelDestination(custom, 'openai-compatible', 'x-cloud').locality).toBe('user-trusted');
    const openai = endpointOf(builtIn('openai'));
    expect(modelDestination(openai, 'openai-compatible', 'gpt').consentOrigins).toEqual([
      'https://api.openai.com:443',
    ]);
  });
});
