// Provider profiles and per-role selections (SPEC §3.5, §10), persisted in `settings` without
// keys. Changing a profile's base URL to another origin clears its key bindings (keyring entry and
// environment-variable binding) before anything else can use the profile.
import { createHash, randomUUID } from 'node:crypto';
import type { SecretStore } from '../../secrets/secret-store.js';
import type { LlmRole } from '../provider.js';
import { BUILT_IN_PROFILES } from './builtins.js';
import { classifyEndpoint } from './locality.js';
import type { SettingsStore } from './settings-store.js';
import {
  type EnvKeyBinding,
  type KeyRefBinding,
  type ProviderProfile,
  ProviderProfileSchema,
  type RoleAssignments,
  RoleAssignmentsSchema,
  type RoleSelection,
  RoleSelectionSchema,
} from './types.js';

export const PROFILES_SETTINGS_KEY = 'ai.providerProfiles';
export const ROLES_SETTINGS_KEY = 'ai.roles';

export type ProfileErrorCode = 'not_found' | 'invalid' | 'endpoint_refused' | 'built_in';

export class ProfileError extends Error {
  override readonly name = 'ProfileError';
  readonly code: ProfileErrorCode;

  constructor(code: ProfileErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface CustomProfileInput {
  readonly label: string;
  readonly adapter: ProviderProfile['adapter'];
  readonly baseUrl: string;
}

export interface ProfilePatch {
  readonly label?: string;
  readonly baseUrl?: string;
}

/**
 * The keyring entry name for a profile's API key. With an origin it is the prefix of every entry
 * for that profile and canonical origin; with a nonce as well, one binding's own entry. Each stored
 * key gets a fresh entry, so an entry whose deletion failed is never reused for another origin.
 * Without an origin it is the legacy per-profile name, which is never read as a key.
 */
export function apiKeySecretName(profileId: string, origin?: string, nonce?: string): string {
  const base = `provider-api-key:${profileId}`;
  if (origin === undefined) return base;
  const digest = createHash('sha256').update(origin).digest('hex').slice(0, 16);
  return nonce === undefined ? `${base}:${digest}:` : `${base}:${digest}:${nonce}`;
}

function originOf(profile: ProviderProfile): string {
  const result = classifyEndpoint(profile);
  if (!result.ok) throw new ProfileError('endpoint_refused', result.message);
  return result.endpoint.origin;
}

export class ProviderProfileStore {
  private readonly settings: SettingsStore;
  private readonly secrets: SecretStore;
  private readonly newId: () => string;

  constructor(settings: SettingsStore, secrets: SecretStore, newId: () => string = randomUUID) {
    this.settings = settings;
    this.secrets = secrets;
    this.newId = newId;
  }

  /** Built-in profiles (with any stored edits) first, then custom profiles. */
  list(): readonly ProviderProfile[] {
    const stored = this.stored();
    const byId = new Map(stored.map((profile) => [profile.id, profile]));
    const builtInIds = new Set(BUILT_IN_PROFILES.map((profile) => profile.id));
    // A stored built-in contributes only its editable fields; kind and adapter stay fixed.
    const builtIns = BUILT_IN_PROFILES.map((profile) => {
      const edit = byId.get(profile.id);
      if (edit === undefined) return profile;
      const { label, baseUrl, apiKeyRef, apiKeyEnv } = edit;
      return { ...profile, label, baseUrl, apiKeyRef, apiKeyEnv };
    });
    const customs = stored.filter((profile) => !profile.builtIn && !builtInIds.has(profile.id));
    return [...builtIns, ...customs];
  }

  get(id: string): ProviderProfile | undefined {
    return this.list().find((profile) => profile.id === id);
  }

  require(id: string): ProviderProfile {
    const profile = this.get(id);
    if (profile === undefined)
      throw new ProfileError('not_found', `Unknown provider profile ${id}`);
    return profile;
  }

  /** Adds a custom profile; a plain-http non-loopback base URL is refused. */
  addCustom(input: CustomProfileInput): ProviderProfile {
    const parsed = ProviderProfileSchema.safeParse({
      id: `custom-${this.newId()}`,
      label: input.label,
      kind: 'custom',
      adapter: input.adapter,
      baseUrl: input.baseUrl.trim(),
      builtIn: false,
      apiKeyRef: null,
      apiKeyEnv: null,
    });
    if (!parsed.success) throw new ProfileError('invalid', 'Invalid provider profile');
    originOf(parsed.data);
    this.save(parsed.data);
    return parsed.data;
  }

  /**
   * Edits a profile. If the new base URL resolves to another origin, both key bindings are
   * cleared and the stored key is deleted before the edit is saved, so the old key can never be
   * sent to the new origin.
   */
  async update(id: string, patch: ProfilePatch): Promise<ProviderProfile> {
    const current = this.require(id);
    const parsed = ProviderProfileSchema.safeParse({
      ...current,
      ...(patch.label === undefined ? {} : { label: patch.label }),
      ...(patch.baseUrl === undefined ? {} : { baseUrl: patch.baseUrl.trim() }),
    });
    if (!parsed.success) throw new ProfileError('invalid', 'Invalid provider profile');
    const next = parsed.data;
    const nextOrigin = originOf(next);
    if (current.apiKeyRef !== null && current.apiKeyRef.origin !== nextOrigin) {
      await this.forgetSecret(current.apiKeyRef.ref);
    }
    const updated: ProviderProfile = {
      ...next,
      apiKeyRef: current.apiKeyRef?.origin === nextOrigin ? current.apiKeyRef : null,
      apiKeyEnv: current.apiKeyEnv?.origin === nextOrigin ? current.apiKeyEnv : null,
    };
    this.save(updated);
    return updated;
  }

  /** Removes a custom profile, its key and any role that used it. */
  async remove(id: string): Promise<void> {
    const profile = this.require(id);
    if (profile.builtIn) throw new ProfileError('built_in', 'Built-in profiles cannot be removed');
    if (profile.apiKeyRef !== null) await this.forgetSecret(profile.apiKeyRef.ref);
    this.writeStored(this.stored().filter((entry) => entry.id !== id));
    const roles = this.roles();
    for (const role of ['planner', 'analyzer'] as const) {
      if (roles[role]?.profileId === id) this.setRole(role, null);
    }
  }

  /** Records (or clears) the keyring binding; the binding origin must be the current origin. */
  setKeyBinding(id: string, binding: KeyRefBinding | null): ProviderProfile {
    const profile = this.require(id);
    if (binding !== null && binding.origin !== originOf(profile)) {
      throw new ProfileError('invalid', 'A key binding must name the profile origin');
    }
    const updated = { ...profile, apiKeyRef: binding };
    this.save(updated);
    return updated;
  }

  /** Records (or clears) the CLI environment-variable binding for the current origin. */
  setEnvBinding(id: string, name: string | null): ProviderProfile {
    const profile = this.require(id);
    const binding: EnvKeyBinding | null =
      name === null ? null : { name, origin: originOf(profile) };
    const parsed = ProviderProfileSchema.safeParse({ ...profile, apiKeyEnv: binding });
    if (!parsed.success) throw new ProfileError('invalid', 'Invalid environment variable name');
    this.save(parsed.data);
    return parsed.data;
  }

  roles(): RoleAssignments {
    const parsed = RoleAssignmentsSchema.safeParse(this.settings.read(ROLES_SETTINGS_KEY));
    return parsed.success ? parsed.data : { planner: null, analyzer: null };
  }

  /** Picks the profile and model for one role. */
  setRole(role: LlmRole, selection: RoleSelection | null): RoleAssignments {
    let value: RoleSelection | null = null;
    if (selection !== null) {
      const parsed = RoleSelectionSchema.safeParse(selection);
      if (!parsed.success) throw new ProfileError('invalid', 'Invalid role selection');
      this.require(parsed.data.profileId);
      value = parsed.data;
    }
    const next: RoleAssignments = { ...this.roles(), [role]: value };
    this.settings.write(ROLES_SETTINGS_KEY, next);
    return next;
  }

  private async forgetSecret(ref: string): Promise<void> {
    try {
      await this.secrets.delete(ref);
    } catch {
      // The keyring may be unreachable; the binding is still cleared, so the key is never sent.
    }
  }

  private stored(): ProviderProfile[] {
    const raw = this.settings.read(PROFILES_SETTINGS_KEY);
    if (!Array.isArray(raw)) return [];
    const profiles: ProviderProfile[] = [];
    for (const entry of raw) {
      const parsed = ProviderProfileSchema.safeParse(entry);
      if (parsed.success) profiles.push(parsed.data);
    }
    return profiles;
  }

  private save(profile: ProviderProfile): void {
    const stored = this.stored();
    const index = stored.findIndex((entry) => entry.id === profile.id);
    if (index === -1) stored.push(profile);
    else stored[index] = profile;
    this.writeStored(stored);
  }

  private writeStored(profiles: readonly ProviderProfile[]): void {
    this.settings.write(PROFILES_SETTINGS_KEY, profiles);
  }
}
