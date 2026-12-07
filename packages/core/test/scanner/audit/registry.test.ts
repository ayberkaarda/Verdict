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

const noUserFile: ReadUserFile = () => Promise.resolve(null);
const userFile =
  (text: string, seen: string[] = []): ReadUserFile =>
  (file) => {
    seen.push(file);
    return Promise.resolve(text);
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
  it('falls back to the default registry of each manager', async () => {
    const paths = await workspace();
    expect(
      await resolveAuditRegistry({ paths, pm: 'npm', env: {}, readUserFile: noUserFile }),
    ).toEqual({
      ok: true,
      origin: 'https://registry.npmjs.org:443',
      url: 'https://registry.npmjs.org/',
      source: 'default',
    });
    expect(
      await resolveAuditRegistry({ paths, pm: 'yarn', env: {}, readUserFile: noUserFile }),
    ).toMatchObject({ ok: true, origin: 'https://registry.yarnpkg.com:443', source: 'default' });
  });

  it('orders env > project .npmrc > user .npmrc > default', async () => {
    const paths = await workspace({ '.npmrc': 'registry=https://project.example/npm/\n' });
    const user = userFile('registry=https://user.example/\n');
    expect(
      await resolveAuditRegistry({
        paths,
        pm: 'pnpm',
        env: { NPM_CONFIG_REGISTRY: 'https://env.example:8443' },
        readUserFile: user,
      }),
    ).toMatchObject({ ok: true, origin: 'https://env.example:8443', source: 'env' });
    expect(await resolveAuditRegistry({ paths, pm: 'npm', env: {}, readUserFile: user })).toEqual({
      ok: true,
      origin: 'https://project.example:443',
      url: 'https://project.example/npm/',
      source: 'project_npmrc',
    });
    const bare = await workspace();
    expect(
      await resolveAuditRegistry({ paths: bare, pm: 'npm', env: {}, readUserFile: user }),
    ).toMatchObject({ ok: true, origin: 'https://user.example:443', source: 'user_npmrc' });
  });

  it('reads the user .npmrc from npm_config_userconfig or the home folder', async () => {
    const paths = await workspace();
    const seen: string[] = [];
    const reader = userFile('', seen);
    const custom = path.join(base, 'custom.npmrc');
    await resolveAuditRegistry({
      paths,
      pm: 'npm',
      env: { npm_config_userconfig: custom },
      readUserFile: reader,
    });
    await resolveAuditRegistry({ paths, pm: 'npm', env: {}, homeDir: base, readUserFile: reader });
    expect(seen).toEqual([custom, path.join(base, '.npmrc')]);
  });

  it('refuses a user .npmrc above 256 KB without using it', async () => {
    const home = path.join(base, 'home-big');
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(home, '.npmrc'),
      `registry=https://user.example/\n${'#'.repeat(300 * 1024)}\n`,
    );
    const result = await resolveAuditRegistry({
      paths: await workspace(),
      pm: 'npm',
      env: {},
      homeDir: home,
    });
    expect(result).toMatchObject({ ok: false });
    const small = path.join(base, 'home-small');
    await mkdir(small, { recursive: true });
    await writeFile(path.join(small, '.npmrc'), 'registry=https://user.example/\n');
    expect(await readUserFileCapped(path.join(small, '.npmrc'), 1024)).toContain('user.example');
    expect(await readUserFileCapped(path.join(small, 'missing'), 1024)).toBeNull();
  });

  it('interpolates ${VAR} and refuses a missing variable', async () => {
    const paths = await workspace({
      '.npmrc': 'registry=https://${REG_HOST}/${REG_PATH?}\n',
    });
    expect(
      await resolveAuditRegistry({
        paths,
        pm: 'npm',
        env: { reg_host: 'npm.corp.example' },
        readUserFile: noUserFile,
      }),
    ).toEqual({
      ok: true,
      origin: 'https://npm.corp.example:443',
      url: 'https://npm.corp.example/',
      source: 'project_npmrc',
    });
    const missing = await resolveAuditRegistry({
      paths,
      pm: 'npm',
      env: {},
      readUserFile: noUserFile,
    });
    expect(missing).toEqual({
      ok: false,
      reason: 'the registry in the project .npmrc uses ${REG_HOST}, which is not set',
    });
    const escaped = await workspace({ '.npmrc': 'registry=https://$HOST/\n' });
    expect(
      (await resolveAuditRegistry({ paths: escaped, pm: 'npm', env: {}, readUserFile: noUserFile }))
        .ok,
    ).toBe(false);
  });

  it('refuses credentials, non-http schemes and conflicting env spellings without echoing values', async () => {
    const secret = 'hunter2-token';
    const creds = await workspace({ '.npmrc': `registry=https://user:${secret}@npm.example/\n` });
    const result = await resolveAuditRegistry({
      paths: creds,
      pm: 'npm',
      env: {},
      readUserFile: noUserFile,
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
    const file = await workspace({ '.npmrc': 'registry=file:///etc/\n' });
    expect(
      (await resolveAuditRegistry({ paths: file, pm: 'npm', env: {}, readUserFile: noUserFile }))
        .ok,
    ).toBe(false);
    const conflict = await resolveAuditRegistry({
      paths: await workspace(),
      pm: 'npm',
      env: { npm_config_registry: 'https://a.example', NPM_CONFIG_REGISTRY: 'https://b.example' },
      readUserFile: noUserFile,
    });
    expect(conflict.ok).toBe(false);
  });

  it('uses YARN_REGISTRY and .yarnrc for Yarn classic', async () => {
    const paths = await workspace({
      '.yarnrc': 'registry "https://yarnrc.example"\n',
      '.npmrc': 'registry=https://npmrc.example/\n',
    });
    expect(
      await resolveAuditRegistry({ paths, pm: 'yarn', env: {}, readUserFile: noUserFile }),
    ).toMatchObject({ ok: true, origin: 'https://yarnrc.example:443', source: 'project_yarnrc' });
    expect(
      await resolveAuditRegistry({
        paths,
        pm: 'yarn',
        env: { yarn_registry: 'https://yarn-env.example' },
        readUserFile: noUserFile,
      }),
    ).toMatchObject({ ok: true, origin: 'https://yarn-env.example:443', source: 'env' });
    // npm ignores .yarnrc.
    expect(
      await resolveAuditRegistry({ paths, pm: 'npm', env: {}, readUserFile: noUserFile }),
    ).toMatchObject({ origin: 'https://npmrc.example:443' });
  });

  it('refuses a registry set in pnpm-workspace.yaml', async () => {
    const paths = await workspace({
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\nregistry: https://ws.example/\n",
    });
    expect(
      await resolveAuditRegistry({ paths, pm: 'pnpm', env: {}, readUserFile: noUserFile }),
    ).toMatchObject({ ok: false });
    const plain = await workspace({ 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n" });
    expect(
      await resolveAuditRegistry({ paths: plain, pm: 'pnpm', env: {}, readUserFile: noUserFile }),
    ).toMatchObject({ ok: true, source: 'default' });
  });
});
