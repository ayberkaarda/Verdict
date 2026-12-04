// Secret storage (ADR-0001, SPEC §11.1). Test credentials and provider API keys live in the OS
// keyring: Windows Credential Manager, the Secret Service on Linux. On Linux the Secret Service is
// selected explicitly so that the keyring addon cannot fall back to kernel keyutils silently;
// without it, secrets are kept in memory for the session only and the store says so.

/** `keyring`: survives restarts in the OS keyring. `session`: lost when the engine exits. */
export type SecretPersistence = 'keyring' | 'session';

export interface SecretStore {
  /** Current persistence; a keyring store drops to `session` when its backend goes away. */
  readonly persistence: SecretPersistence;
  /** Why secrets are session-only, when they are. */
  readonly sessionReason: string | null;
  /**
   * Resolves `null` only when the secret is known to be absent. Rejects with
   * {@link SecretInaccessibleError} when the secret may exist but its store cannot be read.
   */
  get(key: string): Promise<string | null>;
  set(key: string, secret: string): Promise<void>;
  /** Resolves `true` if a secret was removed. */
  delete(key: string): Promise<boolean>;
  has(key: string): Promise<boolean>;
  /** Calls `listener` when {@link persistence} changes; returns an unsubscribe function. */
  onPersistenceChange(listener: PersistenceListener): () => void;
}

export interface PersistenceChange {
  readonly persistence: SecretPersistence;
  readonly sessionReason: string | null;
}

export type PersistenceListener = (change: PersistenceChange) => void;

/**
 * The secret may exist, but the store that holds it cannot be reached (for example the Secret
 * Service went away). Distinct from absence, which resolves `null` / `false`.
 */
export class SecretInaccessibleError extends Error {
  override readonly name = 'SecretInaccessibleError';
  readonly key: string;

  constructor(key: string, reason: string, options?: ErrorOptions) {
    super(`secret "${key}" is not accessible: ${reason}`, options);
    this.key = key;
  }
}

/** Default keyring service name; keys are stored as accounts under it. */
export const SECRET_SERVICE_NAME = 'verdict';

/** Validates the key, then runs `op`; an invalid key becomes a rejected promise. */
function withKey<T>(key: string, op: () => Promise<T>): Promise<T> {
  if (key.length === 0 || key.length > 200) {
    return Promise.reject(new RangeError('secret key must be 1-200 characters'));
  }
  return op();
}

/** Verdict's own session-only store; also the backend for tests. */
export class InMemorySecretStore implements SecretStore {
  readonly persistence = 'session';
  readonly sessionReason: string | null;
  private readonly secrets = new Map<string, string>();

  constructor(sessionReason: string | null = null) {
    this.sessionReason = sessionReason;
  }

  get(key: string): Promise<string | null> {
    return withKey(key, () => Promise.resolve(this.secrets.get(key) ?? null));
  }

  set(key: string, secret: string): Promise<void> {
    return withKey(key, () => {
      this.secrets.set(key, secret);
      return Promise.resolve();
    });
  }

  delete(key: string): Promise<boolean> {
    return withKey(key, () => Promise.resolve(this.secrets.delete(key)));
  }

  has(key: string): Promise<boolean> {
    return withKey(key, () => Promise.resolve(this.secrets.has(key)));
  }

  /** Session storage never changes persistence, so listeners are never called. */
  onPersistenceChange(): () => void {
    return () => undefined;
  }
}

/** One keyring entry, as provided by `@napi-rs/keyring`'s `AsyncEntry`. */
export interface KeyringEntry {
  getPassword(): Promise<string | null>;
  setPassword(password: string): Promise<void>;
  deleteCredential(): Promise<boolean>;
}

/** Creates the entry for `account` under `service` (injected so tests never touch the OS). */
export type KeyringEntryFactory = (service: string, account: string) => KeyringEntry;

/** Operation errors that say nothing about whether the backend is reachable. */
const CALLER_ERROR = /ambiguous|too long|invalid|bad encoding|encoding/i;

/** True when a keyring failure means the backend itself is unavailable or inaccessible. */
export function isKeyringUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return !CALLER_ERROR.test(message);
}

/**
 * A store over the OS keyring. Use {@link createSecretStore} to get the right one per platform.
 *
 * When the keyring becomes unavailable during an operation (entry construction or a read/write
 * fails for a reason other than the caller's input), the store switches to session storage for the
 * rest of its lifetime: `persistence` becomes `session`, `sessionReason` explains why, and
 * persistence listeners are notified. Secrets set afterwards live in memory; secrets that are
 * neither in memory nor readable reject with {@link SecretInaccessibleError} rather than reading as
 * absent.
 */
export class KeyringSecretStore implements SecretStore {
  private readonly service: string;
  private readonly entry: KeyringEntryFactory;
  private readonly listeners = new Set<PersistenceListener>();
  private session: InMemorySecretStore | null = null;

  constructor(entry: KeyringEntryFactory, service: string = SECRET_SERVICE_NAME) {
    this.entry = entry;
    this.service = service;
  }

  get persistence(): SecretPersistence {
    return this.session === null ? 'keyring' : 'session';
  }

  get sessionReason(): string | null {
    return this.session?.sessionReason ?? null;
  }

  onPersistenceChange(listener: PersistenceListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get(key: string): Promise<string | null> {
    return withKey(key, async () => {
      if (this.session) return this.fromSession(key);
      try {
        return await this.entry(this.service, key).getPassword();
      } catch (error) {
        this.degrade(error);
        throw new SecretInaccessibleError(key, this.reasonText(), { cause: error });
      }
    });
  }

  set(key: string, secret: string): Promise<void> {
    return withKey(key, async () => {
      if (this.session) return this.session.set(key, secret);
      try {
        await this.entry(this.service, key).setPassword(secret);
      } catch (error) {
        await this.degrade(error).set(key, secret);
      }
    });
  }

  delete(key: string): Promise<boolean> {
    return withKey(key, async () => {
      if (this.session) {
        if (await this.session.delete(key)) return true;
        throw new SecretInaccessibleError(key, this.reasonText());
      }
      try {
        return await this.entry(this.service, key).deleteCredential();
      } catch (error) {
        this.degrade(error);
        throw new SecretInaccessibleError(key, this.reasonText(), { cause: error });
      }
    });
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  /** After degrading, memory answers for keys set this session; other keys are unknown. */
  private async fromSession(key: string): Promise<string | null> {
    const session = this.session;
    const value = session ? await session.get(key) : null;
    if (value !== null) return value;
    throw new SecretInaccessibleError(key, this.reasonText());
  }

  private reasonText(): string {
    return this.sessionReason ?? 'the OS keyring is not available';
  }

  /** Rethrows caller errors; otherwise switches to session storage (once) and notifies. */
  private degrade(error: unknown): InMemorySecretStore {
    if (!isKeyringUnavailable(error)) throw error;
    if (this.session) return this.session;
    const detail = error instanceof Error ? error.message : String(error);
    const session = new InMemorySecretStore(
      `The OS keyring became unavailable (${detail}); secrets are kept for this session only.`,
    );
    this.session = session;
    const change: PersistenceChange = {
      persistence: 'session',
      sessionReason: session.sessionReason,
    };
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // A failing listener must not hide the storage change from the others.
      }
    }
    return session;
  }
}

export interface CreateSecretStoreOptions {
  /** Keyring service name (default {@link SECRET_SERVICE_NAME}). */
  readonly service?: string;
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Entry factory; defaults to `@napi-rs/keyring` pinned to the Secret Service on Linux. */
  readonly entryFactory?: KeyringEntryFactory;
  /**
   * Linux only: resolves `true` when the Secret Service answers. Defaults to a read of a probe
   * entry pinned to the Secret Service, which fails instead of falling back to keyutils.
   */
  readonly probeSecretService?: () => Promise<boolean>;
}

const PROBE_ACCOUNT = '__verdict_probe__';
const PROBE_TIMEOUT_MS = 3000;

/** Loads `@napi-rs/keyring` lazily so the native addon is loaded only when a store is created. */
async function defaultEntryFactory(platform: NodeJS.Platform): Promise<KeyringEntryFactory> {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  // Pin Linux entries to the Secret Service; the option is ignored on other platforms.
  const options = platform === 'linux' ? { linux: { store: 'secret-service' as const } } : null;
  return (service, account) => {
    const entry = new AsyncEntry(service, account, options);
    return {
      getPassword: () => entry.getPassword(),
      setPassword: (password) => entry.setPassword(password),
      deleteCredential: () => entry.deleteCredential(),
    };
  };
}

async function probeWithFactory(factory: KeyringEntryFactory, service: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, PROBE_TIMEOUT_MS);
  });
  try {
    const read = factory(service, PROBE_ACCOUNT)
      .getPassword()
      .then(
        () => true,
        () => false,
      );
    return await Promise.race([read, timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Returns the keyring-backed store, or on Linux without a reachable Secret Service, the
 * session-only in-memory store (`persistence: 'session'`). Never uses kernel keyutils.
 */
export async function createSecretStore(
  options: CreateSecretStoreOptions = {},
): Promise<SecretStore> {
  const platform = options.platform ?? process.platform;
  const service = options.service ?? SECRET_SERVICE_NAME;
  const noSecretService = (): SecretStore =>
    new InMemorySecretStore(
      'The Secret Service is not available; secrets are kept for this session only.',
    );

  if (platform === 'linux' && options.probeSecretService !== undefined) {
    if (!(await options.probeSecretService())) {
      return noSecretService();
    }
  }

  let factory: KeyringEntryFactory;
  try {
    factory = options.entryFactory ?? (await defaultEntryFactory(platform));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return new InMemorySecretStore(
      `The OS keyring could not be loaded (${detail}); secrets are kept for this session only.`,
    );
  }

  if (platform === 'linux' && options.probeSecretService === undefined) {
    if (!(await probeWithFactory(factory, service))) {
      return noSecretService();
    }
  }
  return new KeyringSecretStore(factory, service);
}
