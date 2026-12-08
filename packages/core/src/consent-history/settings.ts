import { DbSettingsStore, type SettingsStore } from '../ai/profiles/settings-store.js';
import { recordConsent, recordConsentSafely, type ConsentHistoryInput } from './store.js';

/**
 * Keeps a persisted settings decision and its log entry in one SQLite transaction. A grant whose
 * entry cannot be written is not granted; a revocation is committed even when its entry cannot
 * be written (failing closed), and the failure is reported as a process warning.
 */
export function withConsentHistory<T>(
  settings: SettingsStore,
  decide: (record: (entry: ConsentHistoryInput) => void) => T,
): T {
  if (!(settings instanceof DbSettingsStore)) return decide(() => undefined);

  // The settings adapter owns the connection. Use it here so existing callers can keep passing
  // a SettingsStore and in-memory consents retain their existing behavior.
  const db = settings.connection;
  return db.sqlite
    .transaction(() =>
      decide((entry) => {
        if (entry.decision === 'revoked') recordConsentSafely(db, entry);
        else recordConsent(db, entry);
      }),
    )
    .immediate();
}
