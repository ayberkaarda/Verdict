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
export {
  createEngineHandlers,
  type EngineHandlerOptions,
  type EngineHandlers,
  type LlmFallbackRequest,
} from './engine/handlers.js';
export * from './engine/grant-scope.js';
export * from './db/mappers/index.js';

export {
  createSecretStore,
  InMemorySecretStore,
  isKeyringUnavailable,
  KeyringSecretStore,
  SecretInaccessibleError,
  SECRET_SERVICE_NAME,
  type CreateSecretStoreOptions,
  type KeyringEntry,
  type KeyringEntryFactory,
  type PersistenceChange,
  type PersistenceListener,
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

export * from './network/index.js';
export * from './policy/index.js';
export * from './process/index.js';
export * from './project/index.js';
export * from './security/index.js';
export * from './analysis/index.js';
export * from './browser/index.js';
export * from './orchestrator/index.js';
export * from './trust/index.js';
export * from './ai/index.js';
export * from './auth/index.js';
export * from './memory/index.js';
export * from './openapi/index.js';
export * from './visual/index.js';
export * from './export/index.js';
export * from './scanner/index.js';
export * from './probes/index.js';
export * from './consent-history/index.js';
export * from './provisioning/index.js';
export {
  normaliseProbeOrigin,
  ProbeOriginError,
  ProbeRun,
  type ProbeBudgetLike,
  type ProbeFindingDraft,
  type ProbeOriginsInput,
  type ProbePhaseInput,
  type ProbeRunHost,
  type ProbeStageFactory,
} from './orchestrator/probe-run.js';
