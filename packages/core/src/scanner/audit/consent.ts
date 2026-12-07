// Dependency-audit consent (SPEC §11.3). Off by default; a consent is stored per canonical project
// folder with the exact registry origin it was given for. Before every audit the registry is
// resolved again, and a different origin is not consented (`registry_changed`), so the user is
// asked again. Session consents (`--allow-audit-registry <origin>`) hold for one process only.

import { z } from 'zod';
import { AuditPackageManagerValues, type AuditPackageManager } from '@verdict/shared';
import type { SettingsStore } from '../../ai/profiles/settings-store.js';
import { withConsentHistory } from '../../consent-history/settings.js';
import { normaliseOrigin } from '../../network/origin-set.js';
import type { AuditConsentCheck, AuditConsentRecord } from '../types.js';

export const AUDIT_CONSENTS_SETTINGS_KEY = 'security.auditConsents';

const RecordSchema = z.object({
  projectPath: z.string().min(1),
  registryOrigin: z.string().min(1),
  packageManager: z.enum(AuditPackageManagerValues),
  grantedAt: z.number(),
});

export class AuditConsentError extends Error {
  override readonly name = 'AuditConsentError';
}

/** Hosts that name "every interface" of a server, never one destination. */
const BIND_ADDRESSES: ReadonlySet<string> = new Set(['0.0.0.0', '[::]']);

/**
 * The consent key of the exact destination `url`: `scheme://host:port` of that very host. Bind
 * addresses (`0.0.0.0`, `[::]`), credentials and non-http(s) schemes give null, so a key never
 * stands for a different host than the one the package manager is pointed at.
 */
export function destinationOrigin(url: URL): string | null {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.hostname === '' || BIND_ADDRESSES.has(url.hostname)) return null;
  try {
    const origin = normaliseOrigin(url);
    return new URL(origin).hostname === url.hostname ? origin : null;
  } catch {
    return null;
  }
}

/**
 * The canonical form of a registry origin a consent can name: a bare http(s) origin without
 * credentials, path, query or fragment, and not a bind address.
 */
export function parseAuditRegistryOrigin(input: string): string {
  const text = input.trim();
  if (!URL.canParse(text)) throw new AuditConsentError('Not an absolute origin');
  const url = new URL(text);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AuditConsentError('A registry origin must use http or https');
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') {
    throw new AuditConsentError('Give the origin only (scheme://host[:port])');
  }
  const origin = destinationOrigin(url);
  if (origin === null) {
    throw new AuditConsentError('Give one registry host (no credentials, no 0.0.0.0 or [::])');
  }
  return origin;
}

function canonicalOrigin(origin: string): string | null {
  return URL.canParse(origin) ? destinationOrigin(new URL(origin)) : null;
}

/** The consent dialog text (SPEC §11.3): who is contacted, with what, and what is ignored. */
export function auditConsentText(
  registryOrigin: string,
  packageManager: AuditPackageManager,
  lockfile: string,
): string {
  return (
    `Verdict will run "${packageManager} audit --json" in this project. ${packageManager} sends ` +
    `the names and versions of every dependency in ${lockfile} to ${registryOrigin}. Scoped ` +
    `registries (@scope:registry) are ignored: scoped packages are sent to ${registryOrigin} ` +
    `as well. The package manager also sends the registry credentials configured in .npmrc, if ` +
    `any. The consent covers only ${registryOrigin}; if the project's registry changes, Verdict ` +
    `asks again.`
  );
}

export interface AuditConsentGrant {
  /** Canonical project folder. */
  readonly projectPath: string;
  readonly registryOrigin: string;
  readonly packageManager: AuditPackageManager;
}

/** Consents given in the Dashboard or Settings, persisted under `security.auditConsents`. */
export class AuditConsentStore implements AuditConsentCheck {
  private readonly settings: SettingsStore;
  private readonly now: () => number;

  constructor(settings: SettingsStore, now: () => number = Date.now) {
    this.settings = settings;
    this.now = now;
  }

  /** Every stored consent, unreadable entries skipped. */
  list(): readonly AuditConsentRecord[] {
    const raw = this.settings.read(AUDIT_CONSENTS_SETTINGS_KEY);
    if (!Array.isArray(raw)) return [];
    const records: AuditConsentRecord[] = [];
    for (const entry of raw) {
      const parsed = RecordSchema.safeParse(entry);
      if (parsed.success) records.push(parsed.data);
    }
    return records;
  }

  /** The consent of one canonical project folder. */
  get(projectPath: string): AuditConsentRecord | undefined {
    return this.list().find((record) => record.projectPath === projectPath);
  }

  isConsented(projectPath: string, registryOrigin: string): boolean {
    const origin = canonicalOrigin(registryOrigin);
    return origin !== null && this.get(projectPath)?.registryOrigin === origin;
  }

  consentedOrigins(projectPath: string): readonly string[] {
    const record = this.get(projectPath);
    return record === undefined ? [] : [record.registryOrigin];
  }

  /** Records (or replaces) the folder's consent for exactly this origin. */
  grant(grant: AuditConsentGrant): AuditConsentRecord {
    const registryOrigin = parseAuditRegistryOrigin(grant.registryOrigin);
    return withConsentHistory(this.settings, (recordDecision) => {
      const records = this.list();
      const existing = records.find((record) => record.projectPath === grant.projectPath);
      if (
        existing?.registryOrigin === registryOrigin &&
        existing.packageManager === grant.packageManager
      ) {
        return existing;
      }
      const record: AuditConsentRecord = {
        projectPath: grant.projectPath,
        registryOrigin,
        packageManager: grant.packageManager,
        grantedAt: this.now(),
      };
      const others = records.filter((entry) => entry.projectPath !== grant.projectPath);
      this.settings.write(AUDIT_CONSENTS_SETTINGS_KEY, [...others, record]);
      recordDecision({
        kind: 'audit_consent',
        decision: 'granted',
        path: record.projectPath,
        origin: registryOrigin,
        at: record.grantedAt,
      });
      return record;
    });
  }

  /** True if a consent was removed. */
  revoke(projectPath: string): boolean {
    return withConsentHistory(this.settings, (recordDecision) => {
      const records = this.list();
      const existing = records.find((record) => record.projectPath === projectPath);
      if (existing === undefined) return false;
      const remaining = records.filter((record) => record.projectPath !== projectPath);
      this.settings.write(AUDIT_CONSENTS_SETTINGS_KEY, remaining);
      recordDecision({
        kind: 'audit_consent',
        decision: 'revoked',
        path: projectPath,
        origin: existing.registryOrigin,
        at: this.now(),
      });
      return true;
    });
  }
}

/**
 * Consents for one process only, from `--allow-audit-registry <origin>` flags: any project folder
 * may be audited against these origins. They are not tied to a folder, so they never report a
 * changed registry (`consentedOrigins` is empty): without a match the reason is `no_consent`.
 */
export class SessionAuditConsents implements AuditConsentCheck {
  private readonly origins: ReadonlySet<string>;

  constructor(origins: Iterable<string>) {
    this.origins = new Set([...origins].map(parseAuditRegistryOrigin));
  }

  isConsented(_projectPath: string, registryOrigin: string): boolean {
    const origin = canonicalOrigin(registryOrigin);
    return origin !== null && this.origins.has(origin);
  }

  consentedOrigins(): readonly string[] {
    return [];
  }

  list(): readonly string[] {
    return [...this.origins];
  }
}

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
