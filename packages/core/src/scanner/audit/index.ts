// Dependency audit (SPEC §4.4, §11.3): `<pm> audit --json` for a trusted, consented project.
export {
  AUDIT_CONSENTS_SETTINGS_KEY,
  AuditConsentError,
  AuditConsentStore,
  anyAuditConsent,
  auditConsentText,
  destinationOrigin,
  parseAuditRegistryOrigin,
  SessionAuditConsents,
  type AuditConsentGrant,
} from './consent.js';
export {
  detectPackageManager,
  LOCKFILES,
  parsePackageManagerField,
  type PackageManagerDetection,
} from './package-manager.js';
export {
  mapSeverity,
  parseAuditOutput,
  parseLegacyAdvisories,
  parseNpmAuditV2,
  parseYarnClassicNdjson,
  type AuditParseResult,
} from './parse.js';
export {
  CONFIG_MAX_BYTES,
  DEFAULT_NPM_REGISTRY,
  DEFAULT_YARN_REGISTRY,
  readUserFileCapped,
  resolveAuditRegistry,
  type AuditRegistryResolution,
  type ReadUserFile,
  type ResolveAuditRegistryInput,
} from './registry.js';
export {
  assertAuditLauncher,
  AUDIT_ENV_ALLOWLIST,
  AUDIT_KILL_SETTLE_MS,
  AUDIT_STDERR_KEEP_CHARS,
  AUDIT_MAX_STDOUT_BYTES,
  AUDIT_PROCESS_NAME,
  AUDIT_TIMEOUT_MS,
  auditEnvironment,
  runDependencyAudit,
  type AuditRunnerHooks,
  type AuditTreeKill,
} from './runner.js';
export { inspectAudit, type AuditStatusOptions } from './status.js';
export { advisoriesToCandidates, advisoryTarget } from './to-findings.js';
