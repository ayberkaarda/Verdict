import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudConsentStore } from '../../src/ai/consent.js';
import { DbSettingsStore } from '../../src/ai/profiles/settings-store.js';
import { listConsentHistory } from '../../src/consent-history/index.js';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { AuditConsentStore } from '../../src/scanner/audit/consent.js';
import { WorkspaceTrustStore } from '../../src/trust/trust-store.js';

let db: DatabaseService;
let root: string;
let at: number;

beforeEach(() => {
  db = createDatabase({ filePath: ':memory:' });
  root = mkdtempSync(join(tmpdir(), 'verdict-consent-history-'));
  at = 100;
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const now = (): number => ++at;

describe('persisted decision hooks', () => {
  it('records one trust entry per grant and revocation with the canonical path', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'echo seed' } }));
    const trust = new WorkspaceTrustStore(db, now);
    const { snapshot } = await trust.grant(root);
    const path = snapshot.canonicalPath;
    expect(await trust.revoke(root)).toBe(true);
    expect(await trust.revoke(root)).toBe(false);
    const entries = listConsentHistory(db).entries;
    expect(entries).toMatchObject([
      { kind: 'workspace_trust', decision: 'revoked', path, origin: null, at: 102 },
      { kind: 'workspace_trust', decision: 'granted', path, origin: null, at: 101 },
    ]);
    expect(JSON.stringify(entries)).not.toContain('echo seed');
  });

  it('appends one cloud entry per settings change', () => {
    const cloud = new CloudConsentStore(new DbSettingsStore(db), now);
    const { origin } = cloud.grant('https://PROVIDER.example');
    expect(cloud.grant(origin)).toEqual({ origin, grantedAt: 101 });
    expect(cloud.revoke(origin)).toBe(true);
    expect(cloud.revoke(origin)).toBe(false);
    expect(listConsentHistory(db).entries).toMatchObject([
      { kind: 'cloud_consent', decision: 'revoked', origin, path: null, at: 102 },
      { kind: 'cloud_consent', decision: 'granted', origin, path: null, at: 101 },
    ]);
  });

  it('appends audit grants, replacements and revocations with the folder and registry', () => {
    const audit = new AuditConsentStore(new DbSettingsStore(db), now);
    const grant = {
      projectPath: root,
      registryOrigin: 'https://registry.example',
      packageManager: 'npm',
    } as const;
    const first = audit.grant(grant);
    expect(audit.grant(grant)).toEqual(first);
    const second = audit.grant({ ...grant, registryOrigin: 'https://other.example' });
    expect(audit.revoke(root)).toBe(true);
    expect(audit.revoke(root)).toBe(false);
    expect(listConsentHistory(db, { kind: 'audit_consent' }).entries).toMatchObject([
      { decision: 'revoked', path: root, origin: second.registryOrigin, at: 103 },
      { decision: 'granted', path: root, origin: second.registryOrigin, at: 102 },
      { decision: 'granted', path: root, origin: first.registryOrigin, at: 101 },
    ]);
  });

  it('records the audit consent removed by workspace trust revocation', async () => {
    const trust = new WorkspaceTrustStore(db, now);
    const { snapshot } = await trust.grant(root);
    const path = snapshot.canonicalPath;
    const audit = new AuditConsentStore(new DbSettingsStore(db), now);
    const { registryOrigin } = audit.grant({
      projectPath: path,
      registryOrigin: 'https://registry.example',
      packageManager: 'npm',
    });
    await trust.revoke(root);
    expect(audit.get(path)).toBeUndefined();
    expect(listConsentHistory(db, { kind: 'audit_consent' }).entries).toMatchObject([
      { decision: 'revoked', path, origin: registryOrigin },
      { decision: 'granted', path, origin: registryOrigin },
    ]);
  });

  it('rolls back a settings change if the history append fails', () => {
    const cloud = new CloudConsentStore(new DbSettingsStore(db), now);
    db.sqlite.exec(`CREATE TRIGGER reject_append BEFORE INSERT ON consent_history
      BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`);
    expect(() => cloud.grant('https://provider.example')).toThrow('history unavailable');
    expect(cloud.list()).toEqual([]);
    expect(listConsentHistory(db).entries).toEqual([]);
  });
  it('commits revocations even when the history append fails', async () => {
    const cloud = new CloudConsentStore(new DbSettingsStore(db), now);
    const audit = new AuditConsentStore(new DbSettingsStore(db), now);
    const trust = new WorkspaceTrustStore(db, now);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'node x.js' } }));
    cloud.grant('https://provider.example');
    audit.grant({
      projectPath: root,
      registryOrigin: 'https://registry.npmjs.org',
      packageManager: 'npm',
    });
    await trust.grant(root);
    db.sqlite.exec(`CREATE TRIGGER reject_append BEFORE INSERT ON consent_history
      BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`);
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      expect(cloud.revoke('https://provider.example')).toBe(true);
      expect(cloud.list()).toEqual([]);
      expect(audit.revoke(root)).toBe(true);
      expect(audit.list()).toEqual([]);
      expect(await trust.revoke(root)).toBe(true);
      expect(await trust.isTrusted(root)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
    }
  });
});
