import { PROTOCOL_VERSION } from '@verdict/shared';

export { ENGINE_VERSION } from './version.js';

export {
  createDatabase,
  DatabaseService,
  MIGRATIONS_FOLDER,
  type DatabaseOptions,
  type DatabasePragmas,
  type VerdictDb,
  type VerdictSchema,
  type VerdictTx,
} from './db/database.js';
export * as schema from './db/schema.js';
export * from './db/mappers/index.js';

export {
  createSecretStore,
  InMemorySecretStore,
  KeyringSecretStore,
  SECRET_SERVICE_NAME,
  type CreateSecretStoreOptions,
  type KeyringEntry,
  type KeyringEntryFactory,
  type SecretPersistence,
  type SecretStore,
} from './secrets/secret-store.js';

export interface EngineInfo {
  readonly name: string;
  readonly protocolVersion: number;
}

export function getEngineInfo(): EngineInfo {
  return { name: 'verdict-engine', protocolVersion: PROTOCOL_VERSION };
}
