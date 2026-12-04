/**
 * Development-only provider backend for the headless preview and the unit tests. It behaves like
 * the engine where it matters to the UI: it refuses model listing, connection tests and
 * calibration for a cloud origin without a stored consent, never returns a key, and clears a
 * profile's key when its origin changes. Every call is recorded so tests can assert what was sent.
 */
import {
  type CalibrationResult,
  type ConnectionTestResult,
  type ConsentStatus,
  type ProviderModel,
  type ProviderProfile,
  type RoleBindings,
} from '../engine/provider-types';
import type { ProvidersBackend } from '../engine/providers-backend';
import { checkCustomBaseUrl, consentOriginFor, originOf } from '../ui/providers';

export interface DemoProviderCall {
  method: string;
  profileId?: string | undefined;
  origin?: string | undefined;
}

export interface DemoProvidersOptions {
  /** Reply delay in ms (0 in tests). */
  delayMs?: number;
  /** Origins that start with a stored consent; OpenAI by default. */
  consented?: readonly string[];
  /** Start with no model for either role. */
  noRoles?: boolean;
  /** Start with the Analyzer unset (the Planner keeps its local model). */
  noAnalyzer?: boolean;
  /** Wall-clock "now" for timestamps. */
  now?: number;
}

const DAY = 86_400_000;
const AVG_SPEC_TOKENS = 250;
/** Generate-phase budgets used for the demo estimates; only Quick's (60 s) is in SPEC §3.1. */
const GENERATE_SEC = { quick: 60, standard: 180, deep: 540 } as const;
const MAX_TESTS = { quick: 25, standard: 80, deep: 200 } as const;

/** SPEC §3.5 `calibratedMaxTests` per mode, for the demo's numbers. */
export function demoEstimates(tokensPerSec: number): CalibrationResult['estimatedTests'] {
  const estimate = (mode: keyof typeof GENERATE_SEC) =>
    Math.min(
      MAX_TESTS[mode],
      Math.max(1, Math.floor((GENERATE_SEC[mode] * tokensPerSec) / AVG_SPEC_TOKENS)),
    );
  return { quick: estimate('quick'), standard: estimate('standard'), deep: estimate('deep') };
}

function builtIn(
  id: string,
  label: string,
  adapter: ProviderProfile['adapter'],
  baseUrl: string,
  locality: ProviderProfile['locality'],
  extra: Partial<ProviderProfile> = {},
): ProviderProfile {
  return { id, label, adapter, baseUrl, locality, keyStored: false, builtIn: true, ...extra };
}

export const DEMO_PROFILES: readonly ProviderProfile[] = [
  builtIn('ollama', 'Ollama', 'ollama', 'http://localhost:11434', 'local', {
    defaultModel: 'qwen2.5-coder:14b',
  }),
  builtIn('lm-studio', 'LM Studio', 'openai-compatible', 'http://localhost:1234/v1', 'local'),
  builtIn('openai', 'OpenAI', 'openai-compatible', 'https://api.openai.com/v1', 'cloud', {
    keyStored: true,
    keyStorage: 'keyring',
    defaultModel: 'gpt-4.1',
  }),
  builtIn('anthropic', 'Anthropic', 'anthropic', 'https://api.anthropic.com', 'cloud'),
  builtIn(
    'gemini',
    'Google Gemini',
    'openai-compatible',
    'https://generativelanguage.googleapis.com/v1beta/openai',
    'cloud',
  ),
  builtIn('groq', 'Groq', 'openai-compatible', 'https://api.groq.com/openai/v1', 'cloud'),
  builtIn('openrouter', 'OpenRouter', 'openai-compatible', 'https://openrouter.ai/api/v1', 'cloud'),
  builtIn('custom-openai', 'Custom OpenAI-compatible', 'openai-compatible', '', 'cloud'),
  {
    id: 'gateway',
    label: 'LiteLLM gateway',
    adapter: 'openai-compatible',
    baseUrl: 'http://localhost:4000/v1',
    locality: 'user-trusted',
    keyStored: false,
    builtIn: false,
    defaultModel: 'team-coder',
  },
];

const MODELS: Record<string, readonly ProviderModel[]> = {
  ollama: [
    { id: 'qwen2.5-coder:14b', cloudBacked: false },
    { id: 'qwen2.5-coder:7b', cloudBacked: false },
    { id: 'llama3.1:8b', cloudBacked: false },
    { id: 'gpt-oss:120b-cloud', cloudBacked: true },
  ],
  openai: [
    { id: 'gpt-4.1', cloudBacked: false },
    { id: 'gpt-4.1-mini', cloudBacked: false },
    { id: 'o4-mini', cloudBacked: false },
  ],
  anthropic: [
    { id: 'claude-sonnet-4-5', cloudBacked: false },
    { id: 'claude-haiku-4-5', cloudBacked: false },
  ],
  gemini: [
    { id: 'gemini-2.5-pro', cloudBacked: false },
    { id: 'gemini-2.5-flash', cloudBacked: false },
  ],
  groq: [{ id: 'llama-3.3-70b-versatile', cloudBacked: false }],
  openrouter: [{ id: 'openai/gpt-4.1', cloudBacked: false }],
  gateway: [{ id: 'team-coder', cloudBacked: false }],
};

const SPEED: Record<string, number> = { ollama: 41, openai: 84, gateway: 55, anthropic: 72 };
const LATENCY: Record<string, number> = { ollama: 38, openai: 640, gateway: 12, anthropic: 710 };

class DemoError extends Error {
  readonly code: string;
  constructor(code: string, text: string) {
    super(text);
    this.code = code;
  }
}

export function createDemoProvidersBackend(options: DemoProvidersOptions = {}): {
  backend: ProvidersBackend;
  calls: DemoProviderCall[];
} {
  const delay = options.delayMs ?? 0;
  const now = options.now ?? Date.now();
  const calls: DemoProviderCall[] = [];
  const profiles = new Map(DEMO_PROFILES.map((profile) => [profile.id, { ...profile }]));
  const consents = new Map<string, ConsentStatus>();
  for (const origin of options.consented ?? ['https://api.openai.com']) {
    consents.set(origin, { origin, granted: true, grantedAt: now - 6 * DAY });
  }
  let roles: RoleBindings = options.noRoles
    ? { planner: null, analyzer: null }
    : {
        planner: { profileId: 'ollama', model: 'qwen2.5-coder:14b' },
        analyzer: options.noAnalyzer ? null : { profileId: 'openai', model: 'gpt-4.1' },
      };
  const calibrations = new Map<string, CalibrationResult>([
    [
      'ollama:qwen2.5-coder:14b',
      {
        tokensPerSec: 41,
        estimatedTests: demoEstimates(41),
        measuredAt: now - 2 * DAY,
        estimated: false,
      },
    ],
    [
      'openai:gpt-4.1',
      {
        tokensPerSec: 84,
        estimatedTests: demoEstimates(84),
        measuredAt: now - 6 * DAY,
        estimated: false,
      },
    ],
  ]);
  let nextId = 1;

  const reply = <T>(value: T, ms = delay): Promise<T> =>
    ms === 0
      ? Promise.resolve(value)
      : new Promise((resolve) => {
          setTimeout(() => {
            resolve(value);
          }, ms);
        });
  const refuse = (error: DemoError, ms = delay): Promise<never> =>
    ms === 0
      ? Promise.reject(error)
      : new Promise((_, reject) => {
          setTimeout(() => {
            reject(error);
          }, ms);
        });
  const get = (profileId: string): ProviderProfile => {
    const profile = profiles.get(profileId);
    if (profile === undefined) {
      throw new DemoError('not_found', `No profile ${profileId}.`);
    }
    return profile;
  };
  /** Like the engine: no request for a cloud origin without a stored consent. */
  const guard = (profile: ProviderProfile, model?: string) => {
    const info = MODELS[profile.id]?.find((entry) => entry.id === model);
    const origin = consentOriginFor(profile, info);
    if (origin !== null && consents.get(origin)?.granted !== true) {
      throw new DemoError('consent_required', `No consent for ${origin}.`);
    }
  };
  const copy = (profile: ProviderProfile): ProviderProfile => ({ ...profile });

  const backend: ProvidersBackend = {
    list() {
      calls.push({ method: 'list' });
      return reply([...profiles.values()].map(copy));
    },
    save(draft) {
      calls.push({ method: 'save', profileId: draft.id });
      const previous = draft.id === undefined ? undefined : profiles.get(draft.id);
      if (previous?.builtIn === true && previous.baseUrl !== draft.baseUrl) {
        return refuse(new DemoError('invalid', 'Built-in endpoints are fixed.'));
      }
      let locality = previous?.locality ?? 'cloud';
      if (!previous?.builtIn) {
        const check = checkCustomBaseUrl(draft.baseUrl);
        if (!check.ok) {
          return refuse(new DemoError('invalid', check.message));
        }
        locality = check.locality;
      }
      const id = draft.id ?? `custom-${String(nextId++)}`;
      const sameOrigin =
        previous !== undefined && originOf(previous.baseUrl) === originOf(draft.baseUrl);
      const saved: ProviderProfile = {
        id,
        label: draft.label.trim() === '' ? 'Custom endpoint' : draft.label.trim(),
        adapter: draft.adapter,
        baseUrl: draft.baseUrl.trim(),
        locality,
        builtIn: previous?.builtIn ?? false,
        // A key is bound to the origin it was entered for (SPEC §3.5).
        keyStored: sameOrigin && previous.keyStored,
        ...(sameOrigin && previous.keyStorage !== undefined
          ? { keyStorage: previous.keyStorage }
          : {}),
        ...(draft.defaultModel === undefined ? {} : { defaultModel: draft.defaultModel }),
      };
      profiles.set(id, saved);
      return reply(copy(saved));
    },
    setKey(profileId, key) {
      calls.push({ method: 'setKey', profileId });
      const profile = get(profileId);
      if (key.trim().length < 8) {
        return refuse(new DemoError('invalid', 'That key looks too short.'));
      }
      const saved = { ...profile, keyStored: true, keyStorage: 'keyring' as const };
      profiles.set(profileId, saved);
      return reply(copy(saved));
    },
    removeKey(profileId) {
      calls.push({ method: 'removeKey', profileId });
      const saved = { ...get(profileId), keyStored: false };
      delete saved.keyStorage;
      profiles.set(profileId, saved);
      return reply(copy(saved));
    },
    models(profileId) {
      const profile = get(profileId);
      calls.push({ method: 'models', profileId, origin: originOf(profile.baseUrl) ?? undefined });
      try {
        guard(profile);
      } catch (error) {
        return refuse(error as DemoError);
      }
      if (profile.locality === 'cloud' && !profile.keyStored) {
        return refuse(new DemoError('no_key', 'Add an API key to list models.'));
      }
      if (profileId === 'lm-studio') {
        return refuse(new DemoError('unreachable', 'Nothing is listening on localhost:1234.'));
      }
      return reply(
        (MODELS[profileId] ?? [{ id: 'default', cloudBacked: false }]).map((m) => ({ ...m })),
      );
    },
    test(profileId, model) {
      const profile = get(profileId);
      calls.push({ method: 'test', profileId, origin: originOf(profile.baseUrl) ?? undefined });
      try {
        guard(profile, model ?? undefined);
      } catch (error) {
        return refuse(error as DemoError);
      }
      let result: ConnectionTestResult;
      if (profileId === 'lm-studio') {
        result = { ok: false, message: 'Nothing is listening on localhost:1234.' };
      } else if (profile.locality === 'cloud' && !profile.keyStored) {
        result = { ok: false, message: 'No API key stored for this profile.' };
      } else {
        result = { ok: true, latencyMs: LATENCY[profileId] ?? 90, modelAvailable: true };
      }
      return reply(result, delay === 0 ? 0 : Math.max(delay, 500));
    },
    getRoles() {
      calls.push({ method: 'roles.get' });
      return reply(structuredClone(roles));
    },
    setRoles(next) {
      calls.push({ method: 'roles.set' });
      for (const binding of [next.planner, next.analyzer]) {
        if (binding !== null) {
          try {
            guard(get(binding.profileId), binding.model);
          } catch (error) {
            return refuse(error as DemoError);
          }
        }
      }
      roles = structuredClone(next);
      return reply(structuredClone(roles));
    },
    consentStatus(origin) {
      calls.push({ method: 'consent.status', origin });
      return reply(consents.get(origin) ?? { origin, granted: false });
    },
    grantConsent(origin) {
      calls.push({ method: 'consent.grant', origin });
      const consent = { origin, granted: true, grantedAt: Date.now() };
      consents.set(origin, consent);
      return reply(consent);
    },
    revokeConsent(origin) {
      calls.push({ method: 'consent.revoke', origin });
      consents.set(origin, { origin, granted: false });
      return reply({ origin, granted: false });
    },
    recalibrate(profileId, model) {
      const profile = get(profileId);
      calls.push({
        method: 'recalibrate',
        profileId,
        origin: originOf(profile.baseUrl) ?? undefined,
      });
      try {
        guard(profile, model);
      } catch (error) {
        return refuse(error as DemoError);
      }
      const speed = (SPEED[profileId] ?? 30) * (0.94 + (nextId++ % 5) * 0.03);
      const result: CalibrationResult = {
        tokensPerSec: Math.round(speed * 10) / 10,
        estimatedTests: demoEstimates(speed),
        measuredAt: Date.now(),
        estimated: profile.adapter === 'openai-compatible' && profile.locality !== 'cloud',
      };
      calibrations.set(`${profileId}:${model}`, result);
      return reply(result, delay === 0 ? 0 : Math.max(delay, 1100));
    },
    calibration(profileId, model) {
      calls.push({ method: 'calibration.get', profileId });
      const profile = get(profileId);
      try {
        guard(profile, model);
      } catch (error) {
        return refuse(error as DemoError);
      }
      return reply(calibrations.get(`${profileId}:${model}`) ?? null);
    },
  };
  return { backend, calls };
}
