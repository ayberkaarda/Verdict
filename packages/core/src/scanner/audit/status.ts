// What the dependency-audit consent dialog shows for a project folder (SPEC §11.3): package
// manager, lockfile, the registry the audit would contact and whether it is consented. Reads
// files only; contacts nothing.

import type { AuditStatusInfo } from '@verdict/shared';
import type { WorkspaceTrustCheck } from '../../policy/command-policy.js';
import type { PathPolicy } from '../../policy/path-policy.js';
import { auditConsentText, type AuditConsentStore } from './consent.js';
import { detectPackageManager } from './package-manager.js';
import { resolveAuditRegistry, type ReadUserFile } from './registry.js';

export interface AuditStatusOptions {
  readonly trust: WorkspaceTrustCheck;
  readonly consents: AuditConsentStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly readUserFile?: ReadUserFile;
  /** Applied to the unresolved reason. Default: unchanged. */
  readonly redact?: (text: string) => string;
}

/** The audit status of the folder `paths` was created for. */
export async function inspectAudit(
  paths: PathPolicy,
  options: AuditStatusOptions,
): Promise<AuditStatusInfo> {
  const root = paths.root;
  let trusted: boolean;
  try {
    trusted = await options.trust.isTrusted(root);
  } catch {
    trusted = false;
  }
  const detection = await detectPackageManager(paths);
  const stored = options.consents.get(root);
  const consent =
    stored === undefined
      ? null
      : { registryOrigin: stored.registryOrigin, grantedAt: stored.grantedAt };
  const base = {
    canonicalPath: root,
    trusted,
    packageManager: detection.packageManager,
    lockfile: detection.lockfile,
    consent,
  };
  if (detection.status === 'unsupported') {
    return {
      ...base,
      supported: false,
      registry: null,
      unresolvedReason: null,
      consented: false,
      consentText: '',
    };
  }
  const registry = await resolveAuditRegistry({
    paths,
    pm: detection.packageManager,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.readUserFile === undefined ? {} : { readUserFile: options.readUserFile }),
  });
  if (!registry.ok) {
    return {
      ...base,
      supported: true,
      registry: null,
      unresolvedReason: (options.redact ?? ((text: string) => text))(registry.reason),
      consented: false,
      consentText: '',
    };
  }
  return {
    ...base,
    supported: true,
    registry: { origin: registry.origin, source: registry.source },
    unresolvedReason: null,
    consented: stored?.registryOrigin === registry.origin,
    consentText: auditConsentText(registry.origin, detection.packageManager, detection.lockfile),
  };
}
