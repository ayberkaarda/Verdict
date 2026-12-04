/**
 * Renderer-side shapes of the provider API (`engine.providers.*`, SPEC §3.5, §4.8, §10).
 *
 * The engine methods are being added to the shared contract; until they land, these local types
 * describe what the Settings screen, the top bar and the Dashboard read. Swapping them for the
 * shared types is a change to this file only. API keys never appear here: the renderer sends a
 * key once (`setKey`) and afterwards only sees whether one is stored.
 */
import type { RunMode } from './run-events';

/** Roles that pick their own profile and model. */
export type LlmRole = 'planner' | 'analyzer';

export const LLM_ROLES: readonly LlmRole[] = ['planner', 'analyzer'];

/** Where a profile's endpoint runs, which decides consent and the badge (SPEC §4.8). */
export type EndpointLocality = 'local' | 'user-trusted' | 'cloud';

export type ProviderAdapter = 'ollama' | 'openai-compatible' | 'anthropic';

/** Where a stored key lives: the OS keyring, or memory for this session when there is none. */
export type KeyStorage = 'keyring' | 'session';

export interface ProviderProfile {
  id: string;
  label: string;
  adapter: ProviderAdapter;
  baseUrl: string;
  locality: EndpointLocality;
  /** Whether a key is stored for this profile's current origin. The key itself never comes back. */
  keyStored: boolean;
  builtIn: boolean;
  /** Where the stored key lives; the keyring unless the engine says otherwise. */
  keyStorage?: KeyStorage | undefined;
  /** The model a role gets when it picks this profile without naming one. */
  defaultModel?: string | undefined;
}

/** A new or edited custom profile, as sent to `engine.providers.save`. */
export interface ProfileDraft {
  /** Absent for a new profile. */
  id?: string | undefined;
  label: string;
  adapter: ProviderAdapter;
  baseUrl: string;
  defaultModel?: string | undefined;
}

export interface ProviderModel {
  id: string;
  /** Runs off the machine although the endpoint is loopback (Ollama `-cloud` models). */
  cloudBacked: boolean;
}

export interface RoleBinding {
  profileId: string;
  model: string;
}

/** `null`: the role has no model (Quick then runs deterministic checks only). */
export type RoleBindings = Record<LlmRole, RoleBinding | null>;

export interface ConsentStatus {
  /** Exact origin, `scheme://host:port`. */
  origin: string;
  granted: boolean;
  /** Epoch ms of the grant. */
  grantedAt?: number | undefined;
}

export type ConnectionTestResult =
  { ok: true; latencyMs: number; modelAvailable: boolean } | { ok: false; message: string };

export interface CalibrationResult {
  tokensPerSec: number;
  /** Calibrated test estimate per mode (SPEC §3.5 `calibratedMaxTests`). */
  estimatedTests: Partial<Record<RunMode, number>>;
  /** Epoch ms of the measurement. */
  measuredAt: number;
  /** True when the server reported no token usage and tokens were estimated from text. */
  estimated: boolean;
}

/**
 * The destination a cloud-backed Ollama model sends prompts to. A model served through the local
 * Ollama server but run in Ollama's cloud needs a consent naming this origin (SPEC §3.5).
 */
export const OLLAMA_CLOUD_ORIGIN = 'https://ollama.com';
