// The AI layer (SPEC §3.2, §3.5): provider interface and adapters, profiles, keys and consents,
// the call budget, calibration, prompts, the incremental parser, the Planner and SpecGenerator.
export * from './provider.js';
export * from './budget.js';
export * from './calibrator.js';
export * from './capabilities.js';
export * from './consent.js';
export * from './streaming-json-parser.js';
export * from './prompts/index.js';
export * from './providers/index.js';
export {
  BUILT_IN_PROFILES,
  CUSTOM_OPENAI_PROFILE_ID,
  modelListUrl,
  trimBase,
} from './profiles/builtins.js';
export * from './profiles/gate.js';
export * from './profiles/keys.js';
export {
  classifyEndpoint,
  isCloudModelName,
  isLoopbackHost as isLoopbackProviderHost,
  modelDestination,
  OLLAMA_CLOUD_ORIGIN,
  type EndpointClassification,
  type EndpointRefusal,
  type ModelDestination,
  type ProviderEndpoint,
} from './profiles/locality.js';
export * from './profiles/profile-store.js';
export * from './profiles/settings-store.js';
export * from './profiles/types.js';
export * from './planner.js';
export * from './generator.js';
