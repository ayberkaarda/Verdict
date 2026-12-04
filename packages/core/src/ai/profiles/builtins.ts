// Built-in provider profiles (SPEC §3.5) with their base URLs pre-filled. Cloud built-ins name the
// environment variable the CLI reads their key from, bound to the vendor's canonical origin.
import { normaliseOrigin } from '../../network/origin-set.js';
import type { ProviderProfile } from './types.js';

/** The built-in template for a user-run OpenAI-compatible server (llama.cpp, vLLM, a gateway). */
export const CUSTOM_OPENAI_PROFILE_ID = 'custom-openai';

function cloud(
  id: ProviderProfile['kind'],
  label: string,
  adapter: ProviderProfile['adapter'],
  baseUrl: string,
  envName: string,
): ProviderProfile {
  return {
    id,
    label,
    kind: id,
    adapter,
    baseUrl,
    builtIn: true,
    apiKeyRef: null,
    apiKeyEnv: { name: envName, origin: normaliseOrigin(baseUrl) },
  };
}

export const BUILT_IN_PROFILES: readonly ProviderProfile[] = Object.freeze([
  {
    id: 'ollama',
    label: 'Ollama (local)',
    kind: 'ollama',
    adapter: 'ollama',
    baseUrl: 'http://localhost:11434',
    builtIn: true,
    apiKeyRef: null,
    apiKeyEnv: null,
  },
  {
    id: 'lmstudio',
    label: 'LM Studio (local)',
    kind: 'lmstudio',
    adapter: 'openai-compatible',
    baseUrl: 'http://localhost:1234/v1',
    builtIn: true,
    apiKeyRef: null,
    apiKeyEnv: null,
  },
  cloud('openai', 'OpenAI', 'openai-compatible', 'https://api.openai.com/v1', 'OPENAI_API_KEY'),
  cloud('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com', 'ANTHROPIC_API_KEY'),
  cloud(
    'gemini',
    'Google Gemini',
    'openai-compatible',
    'https://generativelanguage.googleapis.com/v1beta/openai',
    'GEMINI_API_KEY',
  ),
  cloud('groq', 'Groq', 'openai-compatible', 'https://api.groq.com/openai/v1', 'GROQ_API_KEY'),
  cloud(
    'openrouter',
    'OpenRouter',
    'openai-compatible',
    'https://openrouter.ai/api/v1',
    'OPENROUTER_API_KEY',
  ),
  {
    id: CUSTOM_OPENAI_PROFILE_ID,
    label: 'Custom OpenAI-compatible',
    kind: 'custom',
    adapter: 'openai-compatible',
    baseUrl: 'http://localhost:8080/v1',
    builtIn: true,
    apiKeyRef: null,
    apiKeyEnv: null,
  },
]);

/** `baseUrl` without trailing slashes, so paths can be appended. */
export function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/**
 * The model-list endpoint of a profile: `/api/tags` for Ollama, `<base>/models` for
 * OpenAI-compatible servers, `/v1/models` (paginated) for Anthropic.
 */
export function modelListUrl(profile: Pick<ProviderProfile, 'adapter' | 'baseUrl'>): string {
  const base = trimBase(profile.baseUrl);
  switch (profile.adapter) {
    case 'ollama':
      return `${base}/api/tags`;
    case 'openai-compatible':
      return `${base}/models`;
    case 'anthropic':
      return `${base}/v1/models`;
  }
}
