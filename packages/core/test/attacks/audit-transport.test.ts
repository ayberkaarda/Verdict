// Regression test from a black-box attack run: a project `.npmrc` with `proxy=` routed the
// consented `npm audit` request (the dependency list) through a host nobody consented to. Project
// configuration that changes how the package manager connects must refuse the audit.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PathPolicy, realpathNative } from '../../src/policy/path-policy.js';
import { resolveAuditRegistry } from '../../src/scanner/audit/registry.js';

let base: string;
let counter = 0;

beforeAll(async () => {
  base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-attack-audit-')));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

async function resolveWith(
  files: Record<string, string>,
  pm: 'npm' | 'pnpm' | 'yarn',
  env: NodeJS.ProcessEnv = {},
) {
  counter += 1;
  const root = path.join(base, `ws${String(counter)}`);
  await mkdir(root, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(root, name), content);
  }
  return resolveAuditRegistry({
    paths: await PathPolicy.create(root),
    pm,
    env,
    homeDir: path.join(base, 'home'),
    globalConfigFiles: [],
    readUserFile: () => Promise.resolve(null),
  });
}

describe('project connection settings', () => {
  it.each([
    'proxy=http://127.0.0.1:4594/',
    'https-proxy=http://127.0.0.1:4594/',
    'HTTPS_PROXY = "http://127.0.0.1:4594/"',
    'http-proxy=http://127.0.0.1:4594/',
    'noproxy=*',
    'strict-ssl=false',
    'cafile=./ca.pem',
    'ca[]="-----BEGIN CERTIFICATE-----"',
    'cert=x',
    'key=x',
    'local-address=127.0.0.2',
  ])('refuses the audit when the project .npmrc sets %s', async (line) => {
    const files = { '.npmrc': `registry=http://127.0.0.1:4592/\r\n${line}\r\n` };
    for (const pm of ['npm', 'pnpm'] as const) {
      const result = await resolveWith(files, pm);
      expect(result.ok).toBe(false);
      // The registry pinned from the environment does not make a project proxy harmless.
      const pinned = await resolveWith(files, pm, {
        npm_config_registry: 'http://127.0.0.1:4592/',
      });
      expect(pinned.ok).toBe(false);
    }
  });

  it('refuses pnpm-workspace.yaml and .yarnrc connection settings', async () => {
    expect(
      (await resolveWith({ 'pnpm-workspace.yaml': 'httpsProxy: http://127.0.0.1:4594\n' }, 'pnpm'))
        .ok,
    ).toBe(false);
    expect(
      (await resolveWith({ '.yarnrc': 'https-proxy "http://127.0.0.1:4594"\n' }, 'yarn')).ok,
    ).toBe(false);
    expect((await resolveWith({ '.yarnrc': 'strict-ssl false\n' }, 'yarn')).ok).toBe(false);
  });

  it('still resolves a project .npmrc with only registry and scoped entries', async () => {
    const result = await resolveWith(
      {
        '.npmrc':
          'registry=http://127.0.0.1:4592/\n@corp:registry=http://127.0.0.1:4592/\n//127.0.0.1:4592/:_authToken=${TOKEN}\nfund=false\n',
      },
      'npm',
    );
    expect(result).toMatchObject({ ok: true, origin: 'http://127.0.0.1:4592' });
  });
});
