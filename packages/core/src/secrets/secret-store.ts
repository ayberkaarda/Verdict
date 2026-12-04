// Secret storage (ADR-0001, SPEC §11.1). Test credentials and provider API keys live in the OS
// keyring: Windows Credential Manager, the Secret Service on Linux. On Linux the Secret Service is
// selected explicitly so that the keyring addon cannot fall back to kernel keyutils silently;
// without it, secrets are kept in memory for the session only and the store says so.

/** `keyring`: survives restarts in the OS keyring. `session`: lost when the engine exits. */
export type SecretPersistence = 'keyring' | 'session';

export interface SecretStore {
  readonly persistence: SecretPersistence;
  /** Why secrets are session-only, when they are. */
  readonly sessionReason: string | null;
  get(key: string): Promise<string | null>;
  set(key: string, secret: string): Promise<void>;
  /** Resolves `true` if a secret was removed. */
  delete(key: string): Promise<boolean>;
  has(key: string): Promise<boolean>;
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
}

/** One keyring entry, as provided by `@napi-rs/keyring`'s `AsyncEntry`. */
export interface KeyringEntry {
  getPassword(): Promise<string | null>;
  setPassword(password: string): Promise<void>;
  deleteCredential(): Promise<boolean>;
}

/** Creates the entry for `account` under `service` (injected so tests never touch the OS). */
export type KeyringEntryFactory = (service: string, account: string) => KeyringEntry;

/** A store over the OS keyring. Use {@link createSecretStore} to get the right one per platform. */
export class KeyringSecretStore implements SecretStore {
  readonly persistence = 'keyring';
  readonly sessionReason = null;
  private readonly service: string;
  private readonly entry: KeyringEntryFactory;

  constructor(entry: KeyringEntryFactory, service: string = SECRET_SERVICE_NAME) {
    this.entry = entry;
    this.service = service;
  }

  get(key: string): Promise<string | null> {
    return withKey(key, () => this.entry(this.service, key).getPassword());
  }

  set(key: string, secret: string): Promise<void> {
    return withKey(key, () => this.entry(this.service, key).setPassword(secret));
  }

  delete(key: string): Promise<boolean> {
    return withKey(key, () => this.entry(this.service, key).deleteCredential());
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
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
