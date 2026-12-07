import {
  anyAuditConsent,
  AuditConsentStore,
  DbSettingsStore,
  SessionAuditConsents,
  type AuditConsentCheck,
  type DatabaseService,
} from '@verdict/core';

/** Parse and normalise the origins using the same rules as the audit runner. */
export function parseAuditConsentFlags(
  origins: readonly string[] = [],
): SessionAuditConsents | { readonly error: string } {
  try {
    return new SessionAuditConsents(origins);
  } catch {
    // A malformed value may contain registry credentials.
    return {
      error:
        '--allow-audit-registry takes a plain http(s) origin such as https://registry.npmjs.org',
    };
  }
}

export function auditConsentCheck(
  db: DatabaseService,
  session?: SessionAuditConsents,
): AuditConsentCheck {
  const stored = new AuditConsentStore(new DbSettingsStore(db));
  return session === undefined ? stored : anyAuditConsent(stored, session);
}
