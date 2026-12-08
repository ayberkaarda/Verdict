// Cloud provider consent (SPEC §4.8). A consent is stored per exact origin (`scheme://host:port`)
// and is required before any request of any kind reaches a cloud origin: model listing, connection
// test, calibration and inference alike. Revoking a consent stops all use of that origin, because
// the provider gate checks it on every request.
import { z } from 'zod';
import { withConsentHistory } from '../consent-history/settings.js';
import { normaliseOrigin } from '../network/origin-set.js';
import type { SettingsStore } from './profiles/settings-store.js';

export const CONSENTS_SETTINGS_KEY = 'ai.cloudConsents';

/** Answers whether an exact origin may receive provider requests. */
export interface CloudConsentCheck {
  isConsented(origin: string): boolean;
}

export interface CloudConsentRecord {
  readonly origin: string;
  readonly grantedAt: number;
}

const RecordSchema = z.object({ origin: z.string().min(1), grantedAt: z.number() });

export class CloudConsentError extends Error {
  override readonly name = 'CloudConsentError';
}

/**
 * The canonical form of a consent origin. Only a bare https origin can be consented to: a path,
 * query, credentials or plain http are refused, so a consent never covers more than one origin.
 */
export function parseConsentOrigin(input: string): string {
  const text = input.trim();
  if (!URL.canParse(text)) throw new CloudConsentError('Not an absolute origin');
  const url = new URL(text);
  if (url.protocol !== 'https:') throw new CloudConsentError('Cloud providers must use https');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') {
    throw new CloudConsentError('Give the origin only (scheme://host[:port])');
  }
  try {
    return normaliseOrigin(url);
  } catch (error) {
    throw new CloudConsentError(error instanceof Error ? error.message : 'Invalid origin');
  }
}

function canonical(origin: string): string | null {
  try {
    return normaliseOrigin(origin);
  } catch {
    return null;
  }
}

/** The consent dialog text (SPEC §4.8). */
export function cloudConsentText(origin: string): string {
  return (
    `Prompts sent to ${origin} contain redacted excerpts of your source code, ARIA snapshots and ` +
    `text of your app's pages, console and server logs, and a summary of the project. Redaction ` +
    `is best effort. Your API key is sent only to this origin.`
  );
}

/** Consents granted in Settings, persisted in `settings`. */
export class CloudConsentStore implements CloudConsentCheck {
  private readonly settings: SettingsStore;
  private readonly now: () => number;

  constructor(settings: SettingsStore, now: () => number = Date.now) {
    this.settings = settings;
    this.now = now;
  }

  list(): readonly CloudConsentRecord[] {
    const raw = this.settings.read(CONSENTS_SETTINGS_KEY);
    if (!Array.isArray(raw)) return [];
    const records: CloudConsentRecord[] = [];
    for (const entry of raw) {
      const parsed = RecordSchema.safeParse(entry);
      if (parsed.success) records.push(parsed.data);
    }
    return records;
  }

  isConsented(origin: string): boolean {
    const key = canonical(origin);
    return key !== null && this.list().some((record) => record.origin === key);
  }

  grant(origin: string): CloudConsentRecord {
    const key = parseConsentOrigin(origin);
    return withConsentHistory(this.settings, (recordDecision) => {
      const records = this.list();
      const existing = records.find((record) => record.origin === key);
      if (existing !== undefined) return existing;
      const record: CloudConsentRecord = { origin: key, grantedAt: this.now() };
      this.settings.write(CONSENTS_SETTINGS_KEY, [...records, record]);
      recordDecision({
        kind: 'cloud_consent',
        decision: 'granted',
        origin: key,
        at: record.grantedAt,
      });
      return record;
    });
  }

  /** Resolves `true` if a consent was removed. */
  revoke(origin: string): boolean {
    const key = canonical(origin);
    if (key === null) return false;
    return withConsentHistory(this.settings, (recordDecision) => {
      const records = this.list();
      const remaining = records.filter((record) => record.origin !== key);
      if (remaining.length === records.length) return false;
      this.settings.write(CONSENTS_SETTINGS_KEY, remaining);
      recordDecision({ kind: 'cloud_consent', decision: 'revoked', origin: key, at: this.now() });
      return true;
    });
  }
}

/** Consents for one process only, e.g. from the CLI's `--allow-cloud-provider <origin>` flags. */
export class SessionConsents implements CloudConsentCheck {
  private readonly origins: ReadonlySet<string>;

  constructor(origins: Iterable<string>) {
    this.origins = new Set([...origins].map(parseConsentOrigin));
  }

  isConsented(origin: string): boolean {
    const key = canonical(origin);
    return key !== null && this.origins.has(key);
  }

  list(): readonly string[] {
    return [...this.origins];
  }
}

/** Consented if any of the checks consents (stored consents plus CLI flags). */
export function anyConsent(...checks: readonly CloudConsentCheck[]): CloudConsentCheck {
  return { isConsented: (origin) => checks.some((check) => check.isConsented(origin)) };
}
