// Key/value access to the `settings` table (SPEC §6), where provider profiles, role selections
// and cloud consents are kept as JSON. Keys never go here; they live in the OS keyring.
import { eq } from 'drizzle-orm';
import type { DatabaseService } from '../../db/database.js';
import { settings } from '../../db/schema.js';

export interface SettingsStore {
  /** The parsed JSON value, or `undefined` when the key is absent or unreadable. */
  read(key: string): unknown;
  write(key: string, value: unknown): void;
  remove(key: string): void;
}

function parse(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

/** Settings backed by the `settings` table. */
export class DbSettingsStore implements SettingsStore {
  private readonly db: DatabaseService;

  constructor(db: DatabaseService) {
    this.db = db;
  }

  /** The connection the settings live on, so a decision and its history entry share a transaction. */
  get connection(): DatabaseService {
    return this.db;
  }

  read(key: string): unknown {
    const row = this.db.db
      .select({ value: settings.valueJson })
      .from(settings)
      .where(eq(settings.key, key))
      .get();
    return row === undefined ? undefined : parse(row.value);
  }

  write(key: string, value: unknown): void {
    const valueJson = JSON.stringify(value);
    this.db.db
      .insert(settings)
      .values({ key, valueJson })
      .onConflictDoUpdate({ target: settings.key, set: { valueJson } })
      .run();
  }

  remove(key: string): void {
    this.db.db.delete(settings).where(eq(settings.key, key)).run();
  }
}

/** Settings kept in memory as JSON text (tests, and the CLI when no database is open). */
export class MemorySettingsStore implements SettingsStore {
  private readonly values = new Map<string, string>();

  read(key: string): unknown {
    const json = this.values.get(key);
    return json === undefined ? undefined : parse(json);
  }

  write(key: string, value: unknown): void {
    this.values.set(key, JSON.stringify(value));
  }

  remove(key: string): void {
    this.values.delete(key);
  }

  /** The raw JSON text of every entry, for leak assertions. */
  dump(): string {
    return [...this.values.entries()].map(([key, json]) => `${key}=${json}`).join('\n');
  }
}
