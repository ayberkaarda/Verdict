import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PathPolicy, realpathNative } from '../../../src/policy/path-policy.js';
import {
  npmrcRegistry,
  readUserFileCapped,
  resolveAuditRegistry,
  yarnrcRegistry,
  type ReadUserFile,
} from '../../../src/scanner/audit/registry.js';

let base: string;
let counter = 0;

beforeAll(async () => {
  base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-registry-')));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A fresh workspace with the given files. */
async function workspace(files: Record<string, string> = {}): Promise<PathPolicy> {
  counter += 1;
  const root = path.join(base, `ws${String(counter)}`);
  await mkdir(root, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(root, name), content);
  }
  return PathPolicy.create(root);
}

/** Files outside the workspace by absolute path; every read is recorded. */
const outsideFiles =
  (files: Record<string, string>, seen: string[] = []): ReadUserFile =>
  (file) => {
    seen.push(file);
    return Promise.resolve(files[file] ?? null);
  };

describe('npmrc and yarnrc readers', () => {
  it('takes only the top-level registry key, last one wins', () => {
    expect(
      npmrcRegistry(
        [
          '; comment',
          '# comment',
          'registry=https://first.example/',
          '@corp:registry=https://scoped.example/',
          '//first.example/:_authToken=secret',
          'registry = "https://second.example/"',
          '[section]',
          'registry=https://section.example/',
        ].join('\r\n'),
      ),
    ).toEqual({ kind: 'value', value: 'https://second.example/' });
    expect(npmrcRegistry('@corp:registry=https://scoped.example/\n')).toEqual({ kind: 'none' });
  });

  it('reads the yarnrc registry and refuses command-scoped registry defaults', () => {
    expect(yarnrcRegistry('registry "https://yarn.example/"\n"@corp:registry" "x"\n')).toEqual({
      kind: 'value',
      value: 'https://yarn.example/',
    });
    expect(yarnrcRegistry('--install.registry "https://x.example"\n').kind).toBe('error');
    expect(yarnrcRegistry('--registry https://x.example\n').kind).toBe('error');
  });
});

describe('resolveAuditRegistry', () => {
  const home = (): string => path.join(base, 'home');
  const userNpmrc = (): string => path.join(home(), '.npmrc');
  /** No global npmrc, the test home, no outside files unless given. */
  const resolve = (
    paths: PathPolicy,
    pm: 'npm' | 'pnpm' | 'yarn',
    env: NodeJS.ProcessEnv = {},
    files: Record<string, string> = {},
    seen: string[] = [],
  ) =>
    resolveAuditRegistry({
      paths,
      pm,
      env,
      homeDir: home(),
      globalConfigFiles: [],
      readUserFile: outsideFiles(files, seen),
    });

  it('falls back to the default registry of each manager', async () => {
    const paths = await workspace();
    expect(await resolve(paths, 'npm')).toEqual({
      ok: true,
      origin: 'https://registry.npmjs.org:443',
      url: 'https://registry.npmjs.org/',
      source: 'default',
    });
    expect(await resolve(paths, 'yarn')).toMatchObject({
      ok: true,
      origin: 'https://registry.yarnpkg.com:443',
      source: 'default',
    });
  });

  it('orders env > project .npmrc > user .npmrc > default', async () => {
    const paths = await workspace({ '.npmrc': 'registry=https://project.example/npm/\n' });
    const user = { [userNpmrc()]: 'registry=https://user.example/\n' };
    expect(
      await resolve(paths, 'pnpm', { NPM_CONFIG_REGISTRY: 'https://env.example:8443' }, user),
    ).toMatchObject({ ok: true, origin: 'https://env.example:8443', source: 'env' });
    expect(await resolve(paths, 'npm', {}, user)).toEqual({
      ok: true,
      origin: 'https://project.example:443',
      url: 'https://project.example/npm/',
      source: 'project_npmrc',
    });
    expect(await resolve(await workspace(), 'npm', {}, user)).toMatchObject({
      ok: true,
      origin: 'https://user.example:443',
      source: 'user_npmrc',
    });
  });

  it('reads the user .npmrc from npm_config_userconfig or the home folder', async () => {
    const paths = await workspace();
    const custom = path.join(base, 'custom.npmrc');
    const seen: string[] = [];
    await resolve(paths, 'npm', { npm_config_userconfig: custom }, {}, seen);
    expect(seen).toContain(custom);
    expect(seen).not.toContain(userNpmrc());
    const second: string[] = [];
    await resolve(paths, 'npm', {}, {}, second);
    expect(second).toContain(userNpmrc());
  });

  it('refuses a user .npmrc above 256 KB without using it', async () => {
    const big = path.join(base, 'home-big');
    await mkdir(big, { recursive: true });
    await writeFile(
      path.join(big, '.npmrc'),
      `registry=https://user.example/\n${'#'.repeat(300 * 1024)}\n`,
    );
    const result = await resolveAuditRegistry({
      paths: await workspace(),
      pm: 'npm',
      env: {},
      homeDir: big,
      globalConfigFiles: [],
    });
    expect(result).toMatchObject({ ok: false });
    const small = path.join(base, 'home-small');
    await mkdir(small, { recursive: true });
    await writeFile(path.join(small, '.npmrc'), 'registry=https://user.example/\n');
    expect(await readUserFileCapped(path.join(small, '.npmrc'), 1024)).toContain('user.example');
    expect(await readUserFileCapped(path.join(small, 'missing'), 1024)).toBeNull();
  });

  it('refuses ${VAR} interpolation instead of expanding host variables', async () => {
    const paths = await workspace({ '.npmrc': 'registry=https://npm.example/${NPM_TOKEN}/\n' });
    const result = await resolve(paths, 'npm', { NPM_TOKEN: 'secret-token-value' });
    expect(result).toEqual({
      ok: false,
      reason: 'the registry in the project .npmrc uses an environment variable',
    });
    const host = await workspace({ '.npmrc': 'registry=https://${REG_HOST}/\n' });
    expect((await resolve(host, 'npm', { REG_HOST: 'npm.example' })).ok).toBe(false);
    expect(
      (await resolve(await workspace(), 'npm', { npm_config_registry: 'https://$HOST/' })).ok,
    ).toBe(false);
  });

  it('refuses credentials, query, fragment, bind addresses and other schemes without echoing values', async () => {
    const secret = 'hunter2-token';
    for (const value of [
      `https://user:${secret}@npm.example/`,
      `https://npm.example/?token=${secret}`,
      `https://npm.example/#${secret}`,
      'https://npm.example/?',
      'http://0.0.0.0:4873/',
      'http://[::]:4873/',
      'file:///etc/',
    ]) {
      const result = await resolve(await workspace({ '.npmrc': `registry=${value}\n` }), 'npm');
      expect(result.ok, value).toBe(false);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    const conflict = await resolve(await workspace(), 'npm', {
      npm_config_registry: 'https://a.example',
      NPM_CONFIG_REGISTRY: 'https://b.example',
    });
    expect(conflict.ok).toBe(false);
    // The key is the exact destination host: localhost stays localhost.
    expect(
      await resolve(await workspace({ '.npmrc': 'registry=http://localhost:4873/\n' }), 'npm'),
    ).toMatchObject({ ok: true, origin: 'http://localhost:4873', url: 'http://localhost:4873/' });
  });

  it('never falls back to the default past a parent-folder or global registry', async () => {
    const paths = await workspace();
    const parent = path.join(path.dirname(paths.root), '.npmrc');
    expect(
      await resolve(paths, 'pnpm', {}, { [parent]: 'registry=https://corp.example/\n' }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('parent folder') as unknown });
    // A parent .npmrc with only scoped or auth entries does not matter.
    expect(
      await resolve(paths, 'npm', {}, { [parent]: '@corp:registry=https://corp.example/\n' }),
    ).toMatchObject({ ok: true, source: 'default' });

    const globalFile = path.join(base, 'prefix', 'etc', 'npmrc');
    const viaGlobal = await resolveAuditRegistry({
      paths,
      pm: 'npm',
      env: { npm_config_globalconfig: globalFile },
      homeDir: home(),
      readUserFile: outsideFiles({ [globalFile]: 'registry=https://global.example/\n' }),
    });
    expect(viaGlobal).toMatchObject({
      ok: false,
      reason: expect.stringContaining('global') as unknown,
    });
    const viaPrefix = await resolveAuditRegistry({
      paths,
      pm: 'npm',
      env: { npm_config_prefix: path.join(base, 'prefix') },
      homeDir: home(),
      readUserFile: outsideFiles({ [globalFile]: 'registry=https://global.example/\n' }),
    });
    expect(viaPrefix.ok).toBe(false);
    const unreadable = await resolveAuditRegistry({
      paths,
      pm: 'npm',
      env: {},
      homeDir: home(),
      globalConfigFiles: [globalFile],
      readUserFile: (file) =>
        file === globalFile ? Promise.reject(new Error('EACCES')) : Promise.resolve(null),
    });
    expect(unreadable.ok).toBe(false);
  });

  it('audits Yarn classic only against its built-in registry', async () => {
    const custom = await workspace({ '.yarnrc': 'registry "https://yarnrc.example"\n' });
    expect(await resolve(custom, 'yarn')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('registry.yarnpkg.com') as unknown,
    });
    expect(
      (await resolve(await workspace(), 'yarn', { yarn_registry: 'https://yarn-env.example' })).ok,
    ).toBe(false);
    const viaNpmrc = await workspace({ '.npmrc': 'registry=https://npmrc.example/\n' });
    expect((await resolve(viaNpmrc, 'yarn')).ok).toBe(false);
    expect(
      (
        await resolve(
          await workspace(),
          'yarn',
          {},
          { [path.join(home(), '.yarnrc')]: 'registry "https://x.example"\n' },
        )
      ).ok,
    ).toBe(false);
    const explicitDefault = await workspace({
      '.yarnrc': 'registry "https://registry.yarnpkg.com"\n',
    });
    expect(await resolve(explicitDefault, 'yarn')).toMatchObject({
      ok: true,
      origin: 'https://registry.yarnpkg.com:443',
      source: 'project_yarnrc',
    });
    // npm ignores .yarnrc.
    const both = await workspace({
      '.yarnrc': 'registry "https://yarnrc.example"\n',
      '.npmrc': 'registry=https://npmrc.example/\n',
    });
    expect(await resolve(both, 'npm')).toMatchObject({ origin: 'https://npmrc.example:443' });
  });

  it('refuses a registry set in pnpm-workspace.yaml', async () => {
    const paths = await workspace({
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\nregistry: https://ws.example/\n",
    });
    expect(await resolve(paths, 'pnpm')).toMatchObject({ ok: false });
    const plain = await workspace({ 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n" });
    expect(await resolve(plain, 'pnpm')).toMatchObject({ ok: true, source: 'default' });
  });
});
