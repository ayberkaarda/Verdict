import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostToolStatusSchema } from '@verdict/shared';
import {
  defaultVersionReader,
  detectHostTools,
  findHostTool,
  hostPathEntries,
  managedLaunchPossible,
  parseToolVersion,
  versionEnv,
} from '../../src/provisioning/index.js';
import { fakeTool, pathOf, tempDir } from './helpers.js';

let host: ReturnType<typeof tempDir>;
let workspace: ReturnType<typeof tempDir>;

beforeEach(() => {
  host = tempDir('verdict-host-');
  workspace = tempDir('verdict-ws-');
});

afterEach(() => {
  host.cleanup();
  workspace.cleanup();
});

describe('host tool discovery', () => {
  it('ignores workspace-local binaries and finds the host ones', async () => {
    const hostBin = join(host.dir, 'bin');
    const hostNode = fakeTool(hostBin, 'node');
    const hostNpm = fakeTool(hostBin, 'npm');
    // A project-local install and a shim folder inside the project come first on PATH.
    const localBin = join(workspace.dir, 'node_modules', '.bin');
    fakeTool(localBin, 'node');
    fakeTool(localBin, 'pnpm');
    const projectShims = join(workspace.dir, 'tools');
    fakeTool(projectShims, 'yarn');
    fakeTool(projectShims, 'node');
    const versions: string[] = [];

    const tools = await detectHostTools({
      env: pathOf(localBin, projectShims, hostBin),
      excludeRoots: [workspace.dir],
      readVersion: (_tool, executable) => {
        versions.push(executable);
        return Promise.resolve('1.2.3');
      },
    });

    for (const tool of tools) HostToolStatusSchema.parse(tool);
    expect(tools).toEqual([
      { name: 'node', found: true, path: hostNode, version: '1.2.3' },
      { name: 'npm', found: true, path: hostNpm, version: '1.2.3' },
      { name: 'pnpm', found: false },
      { name: 'yarn', found: false },
      { name: 'bun', found: false },
    ]);
    // Nothing inside the workspace was ever executed.
    expect(versions.sort()).toEqual([hostNode, hostNpm].sort());
    expect(managedLaunchPossible(tools)).toBe(true);
  });

  it('skips any node_modules folder, relative entries and excluded roots', () => {
    const outside = join(host.dir, 'node_modules', '.bin');
    const entries = hostPathEntries({
      env: pathOf('.', '', 'relative/bin', outside, join(workspace.dir, 'x'), host.dir),
      excludeRoots: [workspace.dir],
    });
    expect(entries).toEqual([host.dir]);
  });

  it('reports missing Node, and no managed launch without it', async () => {
    const hostBin = join(host.dir, 'bin');
    fakeTool(hostBin, 'pnpm');
    const tools = await detectHostTools({
      env: pathOf(hostBin),
      readVersion: () => Promise.resolve(null),
    });
    expect(tools[0]).toEqual({ name: 'node', found: false });
    expect(tools.find((tool) => tool.name === 'pnpm')).toMatchObject({
      found: true,
      version: null,
    });
    expect(managedLaunchPossible(tools)).toBe(false);
    await expect(findHostTool('node', { env: pathOf(hostBin) })).resolves.toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a host PATH link that points into a workspace',
    async () => {
      const shim = fakeTool(join(workspace.dir, 'bin'), 'node');
      const hostBin = join(host.dir, 'bin');
      mkdirSync(hostBin, { recursive: true });
      symlinkSync(shim, join(hostBin, 'node'));
      await expect(
        findHostTool('node', { env: pathOf(hostBin), excludeRoots: [workspace.dir] }),
      ).resolves.toBeNull();
    },
  );

  it('parses version output', () => {
    expect(parseToolVersion('v22.11.0\n')).toBe('22.11.0');
    expect(parseToolVersion('\n10.9.0\r\n')).toBe('10.9.0');
    expect(parseToolVersion('1.1.38-canary.1+abc')).toBe('1.1.38-canary.1+abc');
    expect(parseToolVersion('error: something')).toBeNull();
    expect(parseToolVersion('')).toBeNull();
  });

  it('reads a real version with the fixed command outside any project', async () => {
    const read = defaultVersionReader();
    await expect(read('node', process.execPath)).resolves.toBe(process.versions.node);
  }, 15_000);
  it('runs the version command with only vetted PATH entries, in a private folder', async () => {
    const hostBin = join(host.dir, 'bin');
    const skipped = join(workspace.dir, 'bin');
    const workRoot = join(host.dir, 'private');
    const cwdFile = join(host.dir, 'cwd.txt');
    mkdirSync(hostBin, { recursive: true });
    mkdirSync(skipped, { recursive: true });
    const win = process.platform === 'win32';
    // The tool resolves a helper by name; only the skipped (workspace) entry has one.
    const tool = join(hostBin, win ? 'npm.cmd' : 'npm');
    const helper = join(skipped, win ? 'helper.cmd' : 'helper');
    // A second tool resolves a helper that sits in a vetted entry.
    const vettedBin = join(host.dir, 'vetted');
    mkdirSync(vettedBin, { recursive: true });
    const other = join(hostBin, win ? 'pnpm.cmd' : 'pnpm');
    const vetted = join(vettedBin, win ? 'vetted.cmd' : 'vetted');
    if (win) {
      writeFileSync(tool, `@echo off\r\necho %CD%> "${cwdFile}"\r\ncall helper.cmd\r\n`);
      writeFileSync(helper, '@echo 6.6.6\r\n');
      writeFileSync(other, '@echo off\r\ncall vetted.cmd\r\n');
      writeFileSync(vetted, '@echo 7.7.7\r\n');
    } else {
      writeFileSync(tool, `#!/bin/sh\npwd > '${cwdFile}'\nhelper\n`);
      writeFileSync(helper, '#!/bin/sh\necho 6.6.6\n');
      writeFileSync(other, '#!/bin/sh\nvetted\n');
      writeFileSync(vetted, '#!/bin/sh\necho 7.7.7\n');
      for (const file of [tool, helper, other, vetted]) chmodSync(file, 0o755);
    }
    const tools = await detectHostTools({
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !/^path(?:ext)?$/i.test(key)),
        ),
        ...pathOf(hostBin, skipped, vettedBin),
      },
      excludeRoots: [workspace.dir],
      workRoot,
    });
    expect(tools.find((entry) => entry.name === 'npm')).toMatchObject({
      found: true,
      version: null,
    });
    expect(tools.find((entry) => entry.name === 'pnpm')).toMatchObject({ version: '7.7.7' });
    const cwd = readFileSync(cwdFile, 'utf8').trim();
    expect(realpathSync(join(cwd, '..')).toLowerCase()).toBe(realpathSync(workRoot).toLowerCase());
  }, 15_000);

  it('drops package-manager configuration from the version environment', () => {
    const env = versionEnv(
      {
        PATH: '/evil',
        NODE_OPTIONS: '--require x',
        NODE_PATH: '/evil',
        npm_config_userconfig: '/evil/.npmrc',
        YARN_RC_FILENAME: '.evil',
        COREPACK_HOME: '/evil',
        HOME: '/home/user',
      },
      '/usr/bin/npm',
      'linux',
      ['/usr/local/bin'],
    );
    expect(env).toEqual({
      HOME: '/home/user',
      PATH: '/usr/bin:/usr/local/bin',
      COREPACK_ENABLE_NETWORK: '0',
      COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      COREPACK_ENABLE_PROJECT_SPEC: '0',
      COREPACK_ENABLE_AUTO_PIN: '0',
      YARN_IGNORE_PATH: '1',
    });
  });
});
