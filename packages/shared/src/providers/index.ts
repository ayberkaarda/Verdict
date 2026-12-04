// Shared provider-management shapes (SPEC §3.5, §4.8, §10, §11.1) for every front end. The
// schemas live with the `engine.providers.*` and `engine.auth.credentials.*` contract entries
// (`contract/methods.ts`); these are their inferred types plus the constants front ends need.
import type { z } from 'zod';
import type {
  CalibrationEstimateSchema,
  CloudConsentStatusSchema,
  EndpointLocalitySchema,
  LlmRoleSchema,
  ProviderAdapterSchema,
  ProviderModelInfoSchema,
  ProviderProfileDraftSchema,
  ProviderProfileInfoSchema,
  ProviderTestResultSchema,
  RoleBindingSchema,
  RoleBindingsSchema,
  SecretPersistenceSchema,
  TestCredentialsStatusSchema,
} from '../contract/methods.js';

export type LlmRole = z.infer<typeof LlmRoleSchema>;
export type EndpointLocality = z.infer<typeof EndpointLocalitySchema>;
export type ProviderAdapterName = z.infer<typeof ProviderAdapterSchema>;
export type SecretPersistenceKind = z.infer<typeof SecretPersistenceSchema>;
/** A provider profile as front ends see it; it never carries a key. */
export type ProviderProfileInfo = z.infer<typeof ProviderProfileInfoSchema>;
export type ProviderProfileDraft = z.input<typeof ProviderProfileDraftSchema>;
export type ProviderModelInfo = z.infer<typeof ProviderModelInfoSchema>;
export type RoleBinding = z.infer<typeof RoleBindingSchema>;
export type RoleBindings = z.infer<typeof RoleBindingsSchema>;
export type CloudConsentStatus = z.infer<typeof CloudConsentStatusSchema>;
export type ProviderTestResult = z.infer<typeof ProviderTestResultSchema>;
export type CalibrationEstimate = z.infer<typeof CalibrationEstimateSchema>;
export type TestCredentialsStatus = z.infer<typeof TestCredentialsStatusSchema>;

/** Both roles, in display order. */
export const LLM_ROLES: readonly LlmRole[] = Object.freeze(['planner', 'analyzer']);

/**
 * The destination of a cloud-backed Ollama model, in the WHATWG origin form the provider methods
 * use. Its consent is asked for in addition to any endpoint consent (SPEC §3.5).
 */
export const OLLAMA_CLOUD_ORIGIN = 'https://ollama.com';
