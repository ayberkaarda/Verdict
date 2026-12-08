import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bundledRuntime,
  bundledRuntimeDir,
  detectBundledRuntime,
  isPolicyViolation,
  resolveNodeExecutable,
  setBundledRuntime,
} from '../../src/policy/index.js';
import { fakeTool, pathOf, tempDir } from '../provisioning/helpers.js';

/** The OS's canonical spelling: long names, on-disk case (what the resolver returns). */
const canonical = (file: string): string => realpathSync.native(file);

/** The 8.3 short spelling of an existing path on Windows, if the volume has one. */
function shortName(file: string): string | undefined {
  const output = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${file}") do @echo %~sI`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
  }).stdout.trim();
  return output !== '' && output.toLowerCase() !== file.toLowerCase() ? output : undefined;
}

let workspace: ReturnType<typeof tempDir>;
let host: ReturnType<typeof tempDir>;

beforeEach(() => {
  workspace = tempDir('verdict-ws-');
  host = tempDir('verdict-host-');
});

afterEach(() => {
  setBundledRuntime(undefined);
  workspace.cleanup();
  host.cleanup();
});

describe('bundled runtime detection', () => {
  it('recognises the packaged engine entry on Windows and POSIX', () => {
    expect(
      detectBundledRuntime(
        String.raw`C:\Program Files\Verdict\engine\dist\main.js`,
        String.raw`C:\Program Files\Verdict\node.exe`,
        'win32',
      ),
    ).toBe(String.raw`C:\Program Files\Verdict\node.exe`);
    expect(
      detectBundledRuntime(
        String.raw`C:\Program Files\Verdict\Engine\Dist\main.js`,
        String.raw`C:\Program Files\Verdict\node.exe`,
        'win32',
      ),
    ).toBe(String.raw`C:\Program Files\Verdict\node.exe`);
    expect(
      detectBundledRuntime(
        '/tmp/.mount_V/usr/lib/Verdict/engine/dist/main.js',
        '/tmp/.mount_V/usr/bin/node',
        'linux',
      ),
    ).toBe('/tmp/.mount_V/usr/bin/node');
  });

  it('never takes a workspace build, a relative entry or no entry for a packaged install', () => {
    expect(
      detectBundledRuntime('/home/me/verdict/packages/cli/dist/main.js', '/usr/bin/node', 'linux'),
    ).toBeUndefined();
    expect(detectBundledRuntime('engine/dist/main.js', '/usr/bin/node', 'linux')).toBeUndefined();
    expect(
      detectBundledRuntime('/opt/engine/dist/main.ts', '/usr/bin/node', 'linux'),
    ).toBeUndefined();
    expect(detectBundledRuntime(undefined, '/usr/bin/node', 'linux')).toBeUndefined();
    expect(detectBundledRuntime('', '/usr/bin/node', 'linux')).toBeUndefined();
  });

  it('takes only the Node inside the same install, not the host Node running the entry', () => {
    expect(
      detectBundledRuntime(
        String.raw`C:\Program Files\Verdict\engine\dist\main.js`,
        String.raw`C:\Program Files\nodejs\node.exe`,
        'win32',
      ),
    ).toBeUndefined();
    expect(
      detectBundledRuntime('/opt/Verdict/engine/dist/main.js', '/usr/bin/node', 'linux'),
    ).toBeUndefined();
    expect(
      detectBundledRuntime(
        String.raw`C:\Program Files\Verdict\engine\dist\main.js`,
        String.raw`C:\Program Files\Verdict\evil.exe`,
        'win32',
      ),
    ).toBeUndefined();
    expect(
      detectBundledRuntime(
        '/Applications/Verdict.app/Contents/Resources/engine/dist/main.js',
        '/Applications/Verdict.app/Contents/MacOS/node',
        'darwin',
      ),
    ).toBe('/Applications/Verdict.app/Contents/MacOS/node');
    expect(
      detectBundledRuntime(
        '/usr/lib/Verdict/engine/dist/main.js',
        '/usr/bin/node-x86_64-unknown-linux-gnu',
        'linux',
      ),
    ).toBe('/usr/bin/node-x86_64-unknown-linux-gnu');
  });

  it('records and clears the runtime', () => {
    const node = join(host.dir, 'app', 'node');
    setBundledRuntime(node);
    expect(bundledRuntime()).toBe(node);
    expect(bundledRuntimeDir()).toBe(join(host.dir, 'app'));
    setBundledRuntime(undefined);
    expect(bundledRuntime()).toBeUndefined();
    expect(bundledRuntimeDir()).toBeUndefined();
  });
});

describe('node resolution with a bundled runtime', () => {
  it("falls back to the engine's own Node only when it is not the bundled one", async () => {
    const options = { workspaceRoot: canonical(workspace.dir), env: pathOf(host.dir) };
    await expect(resolveNodeExecutable(options)).resolves.toBe(canonical(process.execPath));

    setBundledRuntime(process.execPath);
    const refused: unknown = await resolveNodeExecutable(options).catch((error: unknown) => error);
    expect(isPolicyViolation(refused)).toBe(true);
    expect(refused).toMatchObject({ code: 'package_manager_not_found' });
  });

  it("never picks the bundled runtime's folder from PATH", async () => {
    const install = join(host.dir, 'install');
    const bundled = fakeTool(install, 'node');
    const hostBin = join(host.dir, 'bin');
    const hostNode = fakeTool(hostBin, 'node');
    setBundledRuntime(bundled);
    await expect(
      resolveNodeExecutable({
        workspaceRoot: canonical(workspace.dir),
        env: pathOf(install, hostBin),
      }),
    ).resolves.toBe(canonical(hostNode));
  });
});

describe.runIf(process.platform === 'win32')('bundled runtime with 8.3 short names', () => {
  /** A bundled install in a folder long enough to get a short name, or `undefined` without one. */
  function shortInstall(): { install: string; short: string; bundled: string } | undefined {
    const install = join(canonical(host.dir), 'Verdict Bundled Install');
    const bundled = fakeTool(install, 'node');
    const short = shortName(install);
    return short === undefined ? undefined : { install, short, bundled };
  }

  it('never picks the bundled folder from PATH when PATH spells it with a short name', async (context) => {
    const found = shortInstall();
    if (found === undefined) return context.skip('no 8.3 names on this volume');
    const hostNode = fakeTool(join(host.dir, 'bin'), 'node');
    setBundledRuntime(found.bundled);
    await expect(
      resolveNodeExecutable({
        workspaceRoot: canonical(workspace.dir),
        env: pathOf(found.short, dirname(hostNode)),
      }),
    ).resolves.toBe(canonical(hostNode));
  });

  it('records the long spelling of a runtime started through a short name', (context) => {
    const found = shortInstall();
    if (found === undefined) return context.skip('no 8.3 names on this volume');
    setBundledRuntime(join(found.short, 'node.exe'));
    expect(bundledRuntime()).toBe(canonical(found.bundled));
    expect(bundledRuntimeDir()).toBe(canonical(found.install));
  });

  it('detects the packaged install when only one of the two paths is short', (context) => {
    const found = shortInstall();
    if (found === undefined) return context.skip('no 8.3 names on this volume');
    const entry = join(found.install, 'engine', 'dist', 'main.js');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '');
    const shortEntry = join(found.short, 'engine', 'dist', 'main.js');
    expect(detectBundledRuntime(entry, join(found.short, 'node.exe'))).toBe(
      canonical(found.bundled),
    );
    expect(detectBundledRuntime(shortEntry, found.bundled)).toBe(canonical(found.bundled));
  });
});
