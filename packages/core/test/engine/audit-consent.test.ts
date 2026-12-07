import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemorySettingsStore } from '../../src/ai/profiles/settings-store.js';
import { createAuditConsentHandlers } from '../../src/engine/audit-consent.js';
import { PathPolicy, realpathNative } from '../../src/policy/path-policy.js';
import {
  AUDIT_CONSENTS_SETTINGS_KEY,
  AuditConsentStore,
  auditConsentText,
  parseAuditRegistryOrigin,
  SessionAuditConsents,
} from '../../src/scanner/audit/consent.js';

const NPM = 'https://registry.npmjs.org:443';

let base: string;
let project: string;
let home: string;

beforeAll(async () => {
  base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-audit-engine-')));
  project = path.join(base, 'app');
  home = path.join(base, 'home');
  await mkdir(project, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(project, 'package.json'), '{"name":"app"}');
  await writeFile(path.join(project, 'package-lock.json'), '{"lockfileVersion":3}');
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

function setup(
  trusted: boolean | (() => boolean) = true,
  openFolder?: (folder: string) => Promise<PathPolicy>,
) {
  const settings = new MemorySettingsStore();
  let now = 1_000;
  const handlers = createAuditConsentHandlers({
    settings,
    trust: { isTrusted: () => (typeof trusted === 'function' ? trusted() : trusted) },
    ...(openFolder === undefined ? {} : { openFolder }),
    env: {},
    homeDir: home,
    now: () => now++,
  });
  return { settings, handlers };
}

describe('audit consent text and store', () => {
  it('names the origin, the payload, scoped registries and credentials', () => {
    const text = auditConsentText(NPM, 'pnpm', 'pnpm-lock.yaml');
    expect(text).toContain(NPM);
    expect(text).toContain('names and versions of every dependency in pnpm-lock.yaml');
    expect(text).toContain('Scoped registries (@scope:registry) are ignored');
    expect(text).toContain('also sends the registry credentials configured in .npmrc, if any');
  });

  it('accepts only bare http(s) origins', () => {
    expect(parseAuditRegistryOrigin('https://registry.npmjs.org/')).toBe(NPM);
    for (const bad of [
      'http://0.0.0.0:4873',
      'http://[::]:4873',
      'ftp://x.example',
      'https://x.example/path',
      'https://u:p@x.example',
      'nope',
    ]) {
      expect(() => parseAuditRegistryOrigin(bad)).toThrow();
    }
  });

  it('keeps one consent per folder and skips malformed entries', () => {
    const settings = new MemorySettingsStore();
    settings.write(AUDIT_CONSENTS_SETTINGS_KEY, [{ projectPath: 'x' }, 'junk']);
    const store = new AuditConsentStore(settings, () => 5);
    expect(store.list()).toEqual([]);
    store.grant({ projectPath: '/p', registryOrigin: 'https://a.example', packageManager: 'npm' });
    store.grant({ projectPath: '/p', registryOrigin: 'https://b.example', packageManager: 'npm' });
    expect(store.list()).toEqual([
      {
        projectPath: '/p',
        registryOrigin: 'https://b.example:443',
        packageManager: 'npm',
        grantedAt: 5,
      },
    ]);
    expect(store.isConsented('/p', 'https://b.example')).toBe(true);
    expect(store.isConsented('/p', 'https://a.example')).toBe(false);
    expect(store.consentedOrigins('/p')).toEqual(['https://b.example:443']);
    expect(store.revoke('/p')).toBe(true);
    expect(store.revoke('/p')).toBe(false);
    const session = new SessionAuditConsents(['https://a.example']);
    expect(session.isConsented('/any', 'https://a.example:443')).toBe(true);
    expect(session.consentedOrigins()).toEqual([]);
  });
});

describe('engine.audit.* handlers', () => {
  it('reports status, grants, lists and revokes', async () => {
    const { handlers } = setup();
    const status = await handlers['engine.audit.status']({ path: project });
    expect(status).toMatchObject({
      canonicalPath: project,
      trusted: true,
      packageManager: 'npm',
      lockfile: 'package-lock.json',
      supported: true,
      registry: { origin: NPM, source: 'default' },
      unresolvedReason: null,
      consent: null,
      consented: false,
    });
    expect(status.consentText).toContain('package-lock.json');

    const granted = await handlers['engine.audit.consent.grant']({
      path: project,
      canonicalPath: status.canonicalPath,
      registryOrigin: 'https://registry.npmjs.org',
    });
    expect(granted).toMatchObject({
      consented: true,
      consent: { registryOrigin: NPM, grantedAt: 1000 },
    });
    expect(await handlers['engine.audit.consents.list']({})).toEqual({
      consents: [
        { projectPath: project, registryOrigin: NPM, packageManager: 'npm', grantedAt: 1000 },
      ],
    });
    expect(await handlers['engine.audit.consent.revoke']({ path: project })).toEqual({
      revoked: true,
    });
    expect(await handlers['engine.audit.consent.revoke']({ path: project })).toEqual({
      revoked: false,
    });
    expect((await handlers['engine.audit.consents.list']({})).consents).toEqual([]);
  });

  it('records nothing for an untrusted folder, another canonical path or another origin', async () => {
    const untrusted = setup(false);
    const refused = await untrusted.handlers['engine.audit.consent.grant']({
      path: project,
      canonicalPath: project,
      registryOrigin: NPM,
    });
    expect(refused).toMatchObject({ trusted: false, consented: false, consent: null });
    expect(untrusted.settings.read(AUDIT_CONSENTS_SETTINGS_KEY)).toBeUndefined();

    const { handlers, settings } = setup();
    await handlers['engine.audit.consent.grant']({
      path: project,
      canonicalPath: path.join(base, 'elsewhere'),
      registryOrigin: NPM,
    });
    const other = await handlers['engine.audit.consent.grant']({
      path: project,
      canonicalPath: project,
      registryOrigin: 'https://mirror.example',
    });
    expect(other).toMatchObject({ consented: false, registry: { origin: NPM } });
    expect(settings.read(AUDIT_CONSENTS_SETTINGS_KEY)).toBeUndefined();
  });

  it('shows a changed registry as not consented and revokes a folder that is gone', async () => {
    const { handlers, settings } = setup();
    await handlers['engine.audit.consent.grant']({
      path: project,
      canonicalPath: project,
      registryOrigin: NPM,
    });
    await writeFile(path.join(project, '.npmrc'), 'registry=https://mirror.example/\n');
    try {
      const changed = await handlers['engine.audit.status']({ path: project });
      expect(changed).toMatchObject({
        consented: false,
        consent: { registryOrigin: NPM },
        registry: { origin: 'https://mirror.example:443', source: 'project_npmrc' },
      });
    } finally {
      await rm(path.join(project, '.npmrc'));
    }
    const gone = path.join(base, 'gone');
    new AuditConsentStore(settings).grant({
      projectPath: gone,
      registryOrigin: NPM,
      packageManager: 'npm',
    });
    expect(await handlers['engine.audit.consent.revoke']({ path: gone })).toEqual({
      revoked: true,
    });
  });

  it('records nothing when trust or the folder changes during the grant', async () => {
    // Trusted while the status is read, untrusted at the write.
    let trustCalls = 0;
    const revoked = setup(() => {
      trustCalls += 1;
      return trustCalls === 1;
    });
    const afterRevoke = await revoked.handlers['engine.audit.consent.grant']({
      path: project,
      canonicalPath: project,
      registryOrigin: NPM,
    });
    expect(afterRevoke.consented).toBe(false);
    expect(revoked.settings.read(AUDIT_CONSENTS_SETTINGS_KEY)).toBeUndefined();

    // The path resolves elsewhere by the time of the write (a swapped link).
    const elsewhere = path.join(base, 'elsewhere-folder');
    await mkdir(elsewhere, { recursive: true });
    let opens = 0;
    const swapped = setup(true, (folder) => {
      opens += 1;
      return PathPolicy.create(opens === 1 ? folder : elsewhere);
    });
    await swapped.handlers['engine.audit.consent.grant']({
      path: project,
      canonicalPath: project,
      registryOrigin: NPM,
    });
    expect(swapped.settings.read(AUDIT_CONSENTS_SETTINGS_KEY)).toBeUndefined();
  });

  it('refuses a bind-address registry origin', async () => {
    const { handlers, settings } = setup();
    const result = await handlers['engine.audit.consent.grant']({
      path: project,
      canonicalPath: project,
      registryOrigin: 'http://0.0.0.0:4873',
    });
    expect(result.consented).toBe(false);
    expect(settings.read(AUDIT_CONSENTS_SETTINGS_KEY)).toBeUndefined();
  });
});
