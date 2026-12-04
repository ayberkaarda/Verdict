// Test credentials (SPEC §10, §11.1): one username/password pair for the app under test, kept only
// through SecretStore (the OS keyring, or memory for this session when there is none). Front ends
// can store, replace or clear it and learn whether it exists; it never comes back to them. Loaded
// values join the redactor's dynamic set.
import { z } from 'zod';
import type { SecretPersistence, SecretStore } from '../secrets/secret-store.js';

/** The keyring account holding the credentials (one JSON entry, so both parts change together). */
export const TEST_CREDENTIALS_SECRET = 'test-credentials';

export interface TestCredentials {
  readonly username: string;
  readonly password: string;
}

export interface TestCredentialsState {
  readonly stored: boolean;
  readonly persistence: SecretPersistence;
  readonly sessionReason: string | null;
}

/** Receives loaded secrets so the redactor masks them literally. */
export interface CredentialSecretSink {
  add(secret: string): void;
}

/** Where AuthBootstrap gets credentials from (the store, or the CLI's environment). */
export interface TestCredentialSource {
  load(): Promise<TestCredentials | null>;
  /**
   * `keyring` when the credentials survive the session; anything else (or absent) means
   * session-only, and nothing derived from them is written to disk.
   */
  readonly persistence?: SecretPersistence;
}

const StoredSchema = z.object({
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(1024),
});

export class TestCredentialStore implements TestCredentialSource {
  readonly #secrets: SecretStore;
  readonly #sink: CredentialSecretSink | undefined;

  constructor(secrets: SecretStore, sink?: CredentialSecretSink) {
    this.#secrets = secrets;
    this.#sink = sink;
  }

  get persistence(): SecretPersistence {
    return this.#secrets.persistence;
  }

  async status(): Promise<TestCredentialsState> {
    let stored = false;
    try {
      stored = await this.#secrets.has(TEST_CREDENTIALS_SECRET);
    } catch {
      // The keyring cannot be read: nothing usable is stored.
    }
    return {
      stored,
      persistence: this.#secrets.persistence,
      sessionReason: this.#secrets.sessionReason,
    };
  }

  async set(credentials: TestCredentials): Promise<TestCredentialsState> {
    const parsed = StoredSchema.parse({
      username: credentials.username.trim(),
      password: credentials.password,
    });
    this.#sink?.add(parsed.username);
    this.#sink?.add(parsed.password);
    await this.#secrets.set(TEST_CREDENTIALS_SECRET, JSON.stringify(parsed));
    return this.status();
  }

  async clear(): Promise<TestCredentialsState> {
    try {
      await this.#secrets.delete(TEST_CREDENTIALS_SECRET);
    } catch {
      // Already absent, or the keyring is gone; either way nothing is left to use.
    }
    return this.status();
  }

  /** The stored credentials, or `null`; an unreadable or malformed entry counts as none. */
  async load(): Promise<TestCredentials | null> {
    let raw: string | null;
    try {
      raw = await this.#secrets.get(TEST_CREDENTIALS_SECRET);
    } catch {
      return null;
    }
    if (raw === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
    const parsed = StoredSchema.safeParse(value);
    if (!parsed.success) return null;
    this.#sink?.add(parsed.data.username);
    this.#sink?.add(parsed.data.password);
    return parsed.data;
  }
}
