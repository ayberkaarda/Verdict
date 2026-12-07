// Dependency audit (SPEC §4.4, §11.3): `<pm> audit --json` for a trusted, consented project.
// Placeholder until the implementation lands; the signatures are final.
import type { AuditConsentCheck, AuditOutcome, AuditRunInput } from '../types.js';

/** Runs the dependency audit, or reports why it did not run. Never throws for a refusal. */
export const runDependencyAudit: (input: AuditRunInput) => Promise<AuditOutcome> = () =>
  Promise.reject(new Error('not implemented'));

/** Consented if any of the checks consents (stored consents plus session flags). */
export function anyAuditConsent(...checks: readonly AuditConsentCheck[]): AuditConsentCheck {
  return {
    isConsented: (projectPath, registryOrigin) =>
      checks.some((check) => check.isConsented(projectPath, registryOrigin)),
    consentedOrigins: (projectPath) => [
      ...new Set(checks.flatMap((check) => check.consentedOrigins(projectPath))),
    ],
  };
}
