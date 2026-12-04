// Provider API keys (SPEC §3.5, §11.1). A key is kept only in the OS keyring through `SecretStore`
// (or read from the profile's environment variable by the CLI), is bound to the canonical origin it
// was entered for, and joins the redactor's dynamic set as soon as it is loaded. A binding whose
// origin is not the profile's current origin yields no key.
import type { SecretStore } from '../../secrets/secret-store.js';
import { classifyEndpoint } from './locality.js';
import { apiKeySecretName, ProfileError, type ProviderProfileStore } from './profile-store.js';

/** Receives every provider key as soon as it is loaded, so the redactor masks it literally. */
export interface DynamicSecretSink {
  add(secret: string): void;
}

/** A growing set of literal secrets; rebuild the redactor from {@link values} when it changes. */
export class DynamicSecretSet implements DynamicSecretSink {
  private readonly secrets = new Set<string>();
  private readonly listeners = new Set<() => void>();

  add(secret: string): void {
    if (secret.length === 0 || this.secrets.has(secret)) return;
    this.secrets.add(secret);
    for (const listener of this.listeners) listener();
  }

  values(): readonly string[] {
    return [...this.secrets];
  }

  /** Called after a new secret was added; returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export interface ResolvedApiKey {
  readonly key: string;
  /** The canonical origin the key is bound to; the gate attaches it only to this origin. */
  readonly origin: string;
  readonly source: 'keyring' | 'env';
}

export type ApiKeyStatus = 'stored' | 'none';

const MAX_KEY_LENGTH = 4096;

/** Environment variables as the CLI sees them. */
export type KeyEnvironment = Readonly<Record<string, string | undefined>>;

export class ProviderKeyVault {
  private readonly profiles: ProviderProfileStore;
  private readonly secrets: SecretStore;
  private readonly sink: DynamicSecretSink;

  constructor(profiles: ProviderProfileStore, secrets: SecretStore, sink: DynamicSecretSink) {
    this.profiles = profiles;
    this.secrets = secrets;
    this.sink = sink;
  }

  /** Stores a key for the profile's current origin. The key is never returned to the caller again. */
  async store(profileId: string, key: string): Promise<void> {
    const profile = this.profiles.require(profileId);
    const value = key.trim();
    if (value.length === 0 || value.length > MAX_KEY_LENGTH || /\s/.test(value)) {
      throw new ProfileError('invalid', 'Invalid API key');
    }
    const origin = this.currentOrigin(profileId);
    const ref = apiKeySecretName(profile.id);
    this.sink.add(value);
    await this.secrets.set(ref, value);
    this.profiles.setKeyBinding(profile.id, { ref, origin });
  }

  async remove(profileId: string): Promise<void> {
    const profile = this.profiles.require(profileId);
    if (profile.apiKeyRef !== null) {
      try {
        await this.secrets.delete(profile.apiKeyRef.ref);
      } finally {
        this.profiles.setKeyBinding(profile.id, null);
      }
    }
  }

  /** Whether a key is stored for the profile's current origin; never reveals the key. */
  async status(profileId: string): Promise<ApiKeyStatus> {
    const profile = this.profiles.require(profileId);
    const binding = profile.apiKeyRef;
    if (binding?.origin !== this.currentOrigin(profileId)) return 'none';
    return (await this.secrets.has(binding.ref)) ? 'stored' : 'none';
  }

  /**
   * The key to attach to requests for this profile, or `null`. With `env` (the CLI), the profile's
   * environment variable wins when its binding names the current origin; otherwise the keyring
   * entry is used, again only when bound to the current origin.
   */
  async resolve(
    profileId: string,
    options: { readonly env?: KeyEnvironment } = {},
  ): Promise<ResolvedApiKey | null> {
    const profile = this.profiles.require(profileId);
    const origin = this.currentOrigin(profileId);
    const envBinding = profile.apiKeyEnv;
    if (options.env !== undefined && envBinding?.origin === origin) {
      const fromEnv = options.env[envBinding.name]?.trim() ?? '';
      if (fromEnv.length > 0) {
        this.sink.add(fromEnv);
        return { key: fromEnv, origin, source: 'env' };
      }
    }
    const binding = profile.apiKeyRef;
    if (binding?.origin !== origin) return null;
    const stored = await this.secrets.get(binding.ref);
    if (stored === null || stored.length === 0) return null;
    this.sink.add(stored);
    return { key: stored, origin, source: 'keyring' };
  }

  private currentOrigin(profileId: string): string {
    const result = classifyEndpoint(this.profiles.require(profileId));
    if (!result.ok) throw new ProfileError('endpoint_refused', result.message);
    return result.endpoint.origin;
  }
}
