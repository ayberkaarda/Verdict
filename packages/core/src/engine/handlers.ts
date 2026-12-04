import type { MethodHandlers } from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { ENGINE_VERSION } from '../version.js';

/** The contract methods core answers. `engine.shutdown` is lifecycle and stays with the host. */
export type EngineHandlers = Omit<Required<MethodHandlers>, 'engine.shutdown'>;

export interface EngineHandlerOptions {
  /** The open, migrated database the engine serves from. */
  readonly db: DatabaseService;
  /** Defaults to {@link ENGINE_VERSION}. */
  readonly engineVersion?: string;
  /** Clock for `receivedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * Builds the core-level JSON-RPC handlers. `engine.ping` reads the database, so a successful ping
 * proves the engine reached core and that core can read its migrated schema.
 */
export function createEngineHandlers(options: EngineHandlerOptions): EngineHandlers {
  const { db } = options;
  const engineVersion = options.engineVersion ?? ENGINE_VERSION;
  const now = options.now ?? Date.now;
  const schemaProbe = db.sqlite.prepare('SELECT count(*) AS n FROM "__drizzle_migrations"');

  return {
    'engine.ping': ({ message }) => {
      const receivedAt = now();
      try {
        const { n } = schemaProbe.get() as { n: number };
        if (n < 1) throw new Error('the database has no applied migrations');
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return Promise.resolve({ message, engineVersion, receivedAt });
    },
  };
}
