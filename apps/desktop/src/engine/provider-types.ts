/**
 * Renderer names for the provider API (`engine.providers.*`, SPEC §3.5, §4.8, §10). The shapes
 * are the shared contract types from `@verdict/shared`; only the constants are defined here, so
 * the renderer bundle takes no runtime code from the contract package. API keys never appear in
 * these types: the renderer sends a key once (`setKey`) and afterwards only sees whether one is
 * stored.
 */
import type {
  CalibrationEstimate,
  CloudConsentStatus,
  EndpointLocality,
  LlmRole,
  OLLAMA_CLOUD_ORIGIN as SHARED_OLLAMA_CLOUD_ORIGIN,
  ProviderAdapterName,
  ProviderModelInfo,
  ProviderProfileDraft,
  ProviderProfileInfo,
  ProviderTestResult,
  RoleBinding,
  RoleBindings,
  SecretPersistenceKind,
} from '@verdict/shared';

export type {
  EndpointLocality,
  LlmRole,
  RoleBinding,
  RoleBindings,
  ProviderAdapterName as ProviderAdapter,
  SecretPersistenceKind as KeyStorage,
  ProviderProfileInfo as ProviderProfile,
  ProviderProfileDraft as ProfileDraft,
  ProviderModelInfo as ProviderModel,
  CloudConsentStatus as ConsentStatus,
  ProviderTestResult as ConnectionTestResult,
  CalibrationEstimate as CalibrationResult,
};

/** Same values as the shared `LLM_ROLES`. */
export const LLM_ROLES: readonly LlmRole[] = ['planner', 'analyzer'];

/**
 * The destination a cloud-backed Ollama model sends prompts to (same value as the shared
 * `OLLAMA_CLOUD_ORIGIN`). A model served through the local Ollama server but run in Ollama's
 * cloud needs a consent naming this origin (SPEC §3.5).
 */
export const OLLAMA_CLOUD_ORIGIN: typeof SHARED_OLLAMA_CLOUD_ORIGIN = 'https://ollama.com';
