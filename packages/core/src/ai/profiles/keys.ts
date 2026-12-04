// Provider API keys (SPEC §3.5, §11.1). A key is kept only in the OS keyring through `SecretStore`
// (or read from the profile's environment variable by the CLI), is bound to the canonical origin it
// was entered for, and joins the redactor's dynamic set as soon as it is loaded. A binding whose
// origin is not the profile's current origin yields no key. Each stored key gets a fresh keyring
// entry named after the profile and origin, and the entry itself records the origin; a read
// verifies both, so an entry that survived a failed delete is never returned for another origin.
import { randomBytes } from 'node:crypto';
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

/** What a keyring entry holds: the key together with the canonical origin it is bound to. */
interface StoredKey {
  readonly v: 1;
  readonly origin: string;
  readonly key: string;
}

function encodeStoredKey(origin: string, key: string): string {
  const value: StoredKey = { v: 1, origin, key };
  return JSON.stringify(value);
}

/** The key in an entry, only when the entry names `origin`; anything else yields `null`. */
function decodeStoredKey(text: string | null, origin: string): string | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Partial<Record<keyof StoredKey, unknown>>;
  if (entry.v !== 1 || entry.origin !== origin || typeof entry.key !== 'string') return null;
  return entry.key.length === 0 ? null : entry.key;
}

const defaultNonce = (): string => randomBytes(8).toString('hex');

/** Environment variables as the CLI sees them. */
export type KeyEnvironment = Readonly<Record<string, string | undefined>>;

export class ProviderKeyVault {
  private readonly profiles: ProviderProfileStore;
  private readonly secrets: SecretStore;
  private readonly sink: DynamicSecretSink;
  private readonly newNonce: () => string;

  constructor(
    profiles: ProviderProfileStore,
    secrets: SecretStore,
    sink: DynamicSecretSink,
    newNonce: () => string = defaultNonce,
  ) {
    this.profiles = profiles;
    this.secrets = secrets;
    this.sink = sink;
    this.newNonce = newNonce;
  }

  /** Stores a key for the profile's current origin. The key is never returned to the caller again. */
  async store(profileId: string, key: string): Promise<void> {
    const profile = this.profiles.require(profileId);
    const value = key.trim();
    if (value.length === 0 || value.length > MAX_KEY_LENGTH || /\s/.test(value)) {
      throw new ProfileError('invalid', 'Invalid API key');
    }
    const origin = this.currentOrigin(profileId);
    const previous = profile.apiKeyRef;
    const ref = apiKeySecretName(profile.id, origin, this.newNonce());
    this.sink.add(value);
    await this.secrets.set(ref, encodeStoredKey(origin, value));
    this.profiles.setKeyBinding(profile.id, { ref, origin });
    if (previous !== null && previous.ref !== ref) await this.forget(previous.ref);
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
    return (await this.boundKey(profileId)) === null ? 'none' : 'stored';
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
    const stored = await this.boundKey(profileId);
    if (stored === null) return null;
    this.sink.add(stored);
    return { key: stored, origin, source: 'keyring' };
  }

  /**
   * The keyring key for the current origin, verified three ways: the binding names the current
   * origin, its entry name belongs to this profile and origin, and the entry records that origin.
   */
  private async boundKey(profileId: string): Promise<string | null> {
    const profile = this.profiles.require(profileId);
    const origin = this.currentOrigin(profileId);
    const binding = profile.apiKeyRef;
    if (binding?.origin !== origin) return null;
    const prefix = apiKeySecretName(profile.id, origin);
    if (!binding.ref.startsWith(prefix) || binding.ref.length === prefix.length) return null;
    return decodeStoredKey(await this.secrets.get(binding.ref), origin);
  }

  private async forget(ref: string): Promise<void> {
    try {
      await this.secrets.delete(ref);
    } catch {
      // An unreachable keyring keeps the old entry; it is never read again (fresh entry names).
    }
  }

  private currentOrigin(profileId: string): string {
    const result = classifyEndpoint(this.profiles.require(profileId));
    if (!result.ok) throw new ProfileError('endpoint_refused', result.message);
    return result.endpoint.origin;
  }
}
