// Provider profile records (SPEC §3.5). Profiles are stored without keys in `settings`; a key
// lives only in the OS keyring and each binding names the canonical origin it was entered for.
import { z } from 'zod';
import type { LlmRole } from '../provider.js';

/** Which built-in a profile comes from; `custom` covers every user-defined endpoint. */
export const ProviderKindValues = [
  'ollama',
  'lmstudio',
  'openai',
  'anthropic',
  'gemini',
  'groq',
  'openrouter',
  'custom',
] as const;
export type ProviderKind = (typeof ProviderKindValues)[number];

export const ProviderAdapterValues = ['ollama', 'openai-compatible', 'anthropic'] as const;

/** Profile ids are short slugs; custom profiles get `custom-<uuid>`. */
export const ProfileIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

/** A keyring entry together with the canonical origin the key was entered for. */
export const KeyRefBindingSchema = z.object({
  ref: z.string().min(1).max(200),
  origin: z.string().min(1),
});
export type KeyRefBinding = z.infer<typeof KeyRefBindingSchema>;

/** The environment variable the CLI reads the key from, bound to a canonical origin. */
export const EnvKeyBindingSchema = z.object({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
  origin: z.string().min(1),
});
export type EnvKeyBinding = z.infer<typeof EnvKeyBindingSchema>;

export const ProviderProfileSchema = z.object({
  id: ProfileIdSchema,
  label: z.string().trim().min(1).max(80),
  kind: z.enum(ProviderKindValues),
  adapter: z.enum(ProviderAdapterValues),
  baseUrl: z.string().min(1).max(2048),
  builtIn: z.boolean(),
  /** Keyring binding; `null` when no key is stored for the current origin. */
  apiKeyRef: KeyRefBindingSchema.nullable(),
  /** CLI environment-variable binding; `null` when none applies to the current origin. */
  apiKeyEnv: EnvKeyBindingSchema.nullable(),
});
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

/** The profile and model one role uses. No model name is hard-coded anywhere. */
export const RoleSelectionSchema = z.object({
  profileId: ProfileIdSchema,
  model: z.string().trim().min(1).max(200),
});
export type RoleSelection = z.infer<typeof RoleSelectionSchema>;

export type RoleAssignments = Readonly<Record<LlmRole, RoleSelection | null>>;

export const RoleAssignmentsSchema = z.object({
  planner: RoleSelectionSchema.nullable(),
  analyzer: RoleSelectionSchema.nullable(),
});
