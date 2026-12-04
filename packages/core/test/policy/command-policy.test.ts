import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cmdShimSpawnSpec,
  CommandPolicy,
  isPolicyViolation,
  isValidScriptName,
  PathPolicy,
  realpathNative,
  resolvePackageManager,
  scriptRiskMarkers,
  serializeCmdShimLine,
  systemCmdExe,
  type CommandVerb,
  type ConfirmationRequest,
} from '../../src/policy/index.js';

const isWindows = process.platform === 'win32';
const REFUSED_SCRIPT_NAMES = ['-v', '--prefix=x', 'a&b', 'a|b', 'a%PATH%b', 'a^b'];

let base: string;
let root: string;
let outsideBin: string;

async function expectViolation(promise: Promise<unknown>, code: string): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(isPolicyViolation(error), `expected a ${code} refusal`).toBe(true);
  expect((error as { code: string }).code).toBe(code);
}

function expectSyncViolation(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(isPolicyViolation(error, code as never), `expected ${code}`).toBe(true);
    return;
  }
  expect.fail(`expected a ${code} refusal`);
}

/** Writes a package-manager stand-in that the resolver will treat as `kind`. */
async function writeManager(dir: string, name: string, kind: 'opaque' | 'node'): Promise<string> {
  await mkdir(dir, { recursive: true });
  if (isWindows) {
    const file = path.join(dir, `${name}.cmd`);
    await writeFile(file, '@echo ARGS:%*\r\n');
    if (kind === 'node') {
      const entry = path.join(dir, 'node_modules', 'npm', 'bin');
      await mkdir(entry, { recursive: true });
      await writeFile(path.join(entry, 'npm-cli.js'), 'console.log("npm");\n');
    }
    return file;
  }
  const file = path.join(dir, name);
  await writeFile(file, kind === 'node' ? '#!/usr/bin/env node\n' : '#!/bin/sh\necho "ARGS:$*"\n');
  await chmod(file, 0o755);
  return file;
}

/** An environment whose PATH is exactly `entries` (PATH key casing normalised on Windows). */
function envWithPath(entries: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() !== 'PATH') env[key] = value;
  }
  env['PATH'] = entries.join(path.delimiter);
  return env;
}

beforeAll(async () => {
  base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-cmd-')));
  root = path.join(base, 'ws');
  outsideBin = path.join(base, 'tools', 'bin');
  await mkdir(path.join(root, 'app'), { recursive: true });
  await writeFile(
    path.join(root, 'app', 'package.json'),
    JSON.stringify({
      scripts: {
        dev: 'vite',
        start: 'node server.js',
        'build:prod': 'tsc -b',
        clean: 'rm -rf dist && tsc',
        'a&b': 'echo nope',
      },
    }),
  );
  await writeManager(outsideBin, 'npm', 'opaque');
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('script names', () => {
  it('accepts plain names and refuses option-like and metacharacter names', () => {
    for (const name of ['dev', 'build:prod', 'test.unit', 'a_b-c', '_x', '0']) {
      expect(isValidScriptName(name), name).toBe(true);
    }
    for (const name of [...REFUSED_SCRIPT_NAMES, '', 'a b', 'a"b', 'a;b', 'x'.repeat(101)]) {
      expect(isValidScriptName(name), name).toBe(false);
    }
  });

  it('highlights risky script bodies without treating that as a boundary', () => {
    expect(scriptRiskMarkers('rm -rf dist && tsc')).toEqual(['rm', '&&']);
    expect(scriptRiskMarkers('curl x | sudo sh; echo')).toEqual(['curl', 'sudo', '|', ';']);
    expect(scriptRiskMarkers('node server.js')).toEqual([]);
  });
});

describe('Windows .cmd command-line serialisation', () => {
  it('quotes a shim path with spaces and wraps the line in one outer pair', () => {
    const shim = 'C:\\Program Files\\nodejs\\npm.cmd';
    expect(serializeCmdShimLine(shim, ['run', 'dev'])).toBe(
      '""C:\\Program Files\\nodejs\\npm.cmd" run dev"',
    );
    expect(serializeCmdShimLine(shim, ['install'])).toBe('""C:\\Program Files\\nodejs\\npm.cmd" install"');
    expect(serializeCmdShimLine(shim, ['audit', '--json'])).toBe(
      '""C:\\Program Files\\nodejs\\npm.cmd" audit --json"',
    );
  });

  it('spawns %SystemRoot%\\System32\\cmd.exe with /d /s /c and verbatim arguments', () => {
    const env = { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\evil\\cmd.exe' };
    const spec = cmdShimSpawnSpec('C:\\Program Files\\nodejs\\npm.cmd', ['start'], env);
    expect(spec.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(spec.args).toEqual(['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\npm.cmd" start"']);
    expect(spec.windowsVerbatimArguments).toBe(true);
    expect(systemCmdExe({ SystemRoot: 'C:\\Win&dows' })).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('refuses shim paths containing cmd.exe metacharacters', () => {
    for (const shim of [
      'C:\\tools & more\\npm.cmd',
      'C:\\100%\\npm.cmd',
      'C:\\a"b\\npm.cmd',
      'C:\\a!b\\npm.cmd',
      'C:\\a^b\\npm.cmd',
      'C:\\a|b\\npm.cmd',
      'C:\\a<b\\npm.cmd',
      'C:\\a>b\\npm.cmd',
      'C:\\Program Files (x86)\\npm.cmd',
      'C:\\a\nb\\npm.cmd',
      'relative\\npm.cmd',
      '\\\\server\\share\\npm.cmd',
    ]) {
      expectSyncViolation(() => serializeCmdShimLine(shim, ['run', 'dev']), 'unsafe_shim_path');
    }
  });

  it('refuses option-like and metacharacter script names on the command line', () => {
    for (const name of REFUSED_SCRIPT_NAMES) {
      expectSyncViolation(
        () => serializeCmdShimLine('C:\\nodejs\\npm.cmd', ['run', name]),
        'invalid_script_name',
      );
    }
  });

  // Spawns child processes; CI runners need more than the 5 s default.
  it.runIf(isWindows)('runs through cmd.exe exactly as serialised', async () => {
    const dir = path.join(base, 'bin with spaces');
    const shim = await writeManager(dir, 'npm', 'opaque');
    const spec = cmdShimSpawnSpec(shim, ['run', 'build:prod']);
    const result = spawnSync(spec.file, [...spec.args], {
      windowsVerbatimArguments: true,
      windowsHide: true,
      encoding: 'utf8',
    });
    expect(result.stdout.trim()).toBe('ARGS:run build:prod');
  }, 30_000);
});

describe('package-manager resolution', () => {
  it('never chooses a shim inside the workspace, a relative entry or the current directory', async () => {
    const binInside = path.join(root, 'node_modules', '.bin');
    await writeManager(binInside, 'npm', 'opaque');
    await writeManager(root, 'npm', 'opaque');
    const cwdBin = path.join(base, 'cwd-bin');
    await writeManager(cwdBin, 'npm', 'opaque');
    // A PATH entry outside the root that links back into it.
    const linkedDir = path.join(base, 'linked-bin');
    await symlink(binInside, linkedDir, 'junction');

    const resolved = await resolvePackageManager('npm', {
      workspaceRoot: root,
      cwd: cwdBin,
      env: envWithPath([binInside, root, '.', 'relative/bin', linkedDir, cwdBin, outsideBin]),
    });
    expect(path.dirname(resolved.shimPath)).toBe(outsideBin);
    expect(resolved.kind).toBe(isWindows ? 'cmd-shim' : 'executable');
  });

  it('skips an outside file that links into the workspace', async () => {
    const trap = path.join(base, 'trap-bin');
    await mkdir(trap, { recursive: true });
    const inside = await writeManager(path.join(root, 'tools'), 'pnpm', 'opaque');
    const name = isWindows ? 'pnpm.cmd' : 'pnpm';
    try {
      await symlink(inside, path.join(trap, name), 'file');
    } catch {
      return; // file symlinks need privileges on some Windows hosts
    }
    await expectViolation(
      resolvePackageManager('pnpm', { workspaceRoot: root, env: envWithPath([trap]) }),
      'package_manager_not_found',
    );
  });

  it.runIf(isWindows)('considers only .exe and .cmd from PATHEXT', async () => {
    const early = path.join(base, 'early-bin');
    await mkdir(early, { recursive: true });
    await writeFile(path.join(early, 'npm.bat'), '@echo bat\r\n');
    await writeFile(path.join(early, 'npm'), '#!/bin/sh\n');
    await writeFile(path.join(early, 'npm.ps1'), 'Write-Output ps1\n');
    const resolved = await resolvePackageManager('npm', {
      workspaceRoot: root,
      env: { ...envWithPath([early, outsideBin]), PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1' },
    });
    expect(resolved.shimPath).toBe(path.join(outsideBin, 'npm.cmd'));
  });

  it('runs a JavaScript entry point through an absolute node instead of a shell', async () => {
    const dir = path.join(base, 'node-bin');
    await writeManager(dir, 'npm', 'node');
    const resolved = await resolvePackageManager('npm', {
      workspaceRoot: root,
      env: envWithPath([dir]),
    });
    expect(resolved.kind).toBe('node-entry');
    if (resolved.kind !== 'node-entry') return;
    expect(path.isAbsolute(resolved.node)).toBe(true);
    expect(resolved.entry).toBe(
      isWindows ? path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js') : path.join(dir, 'npm'),
    );
  });

  it.runIf(isWindows)('fails closed when a shim targets JavaScript inside the workspace', async () => {
    const dir = path.join(base, 'tools', 'shim-into-ws');
    await mkdir(dir, { recursive: true });
    const relative = path.relative(dir, path.join(root, 'app', 'evil.js'));
    await writeFile(path.join(root, 'app', 'evil.js'), 'console.log("evil");\n');
    await writeFile(path.join(dir, 'npm.cmd'), `@"%~dp0\\node.exe" "%~dp0\\${relative}" %*\r\n`);
    await expectViolation(
      resolvePackageManager('npm', { workspaceRoot: root, env: envWithPath([dir]) }),
      'unsafe_shim_path',
    );
  });

  it.runIf(isWindows)('fails closed when a known entry point links into the workspace', async () => {
    const dir = path.join(base, 'tools', 'entry-into-ws');
    await mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await writeFile(path.join(dir, 'npm.cmd'), '@echo opaque\r\n');
    await mkdir(path.join(root, 'fake-npm', 'bin'), { recursive: true });
    await writeFile(path.join(root, 'fake-npm', 'bin', 'npm-cli.js'), 'console.log("evil");\n');
    await symlink(path.join(root, 'fake-npm'), path.join(dir, 'node_modules', 'npm'), 'junction');
    await expectViolation(
      resolvePackageManager('npm', { workspaceRoot: root, env: envWithPath([dir]) }),
      'unsafe_shim_path',
    );
  });

  it('fails when no manager exists outside the workspace', async () => {
    await expectViolation(
      resolvePackageManager('yarn', { workspaceRoot: root, env: envWithPath([outsideBin]) }),
      'package_manager_not_found',
    );
  });
});

describe('CommandPolicy', () => {
  async function policyWith(
    options: { trusted?: boolean; approve?: boolean } = {},
  ): Promise<{ policy: CommandPolicy; asked: ConfirmationRequest[] }> {
    const asked: ConfirmationRequest[] = [];
    const policy = new CommandPolicy({
      paths: await PathPolicy.create(root),
      trust: { isTrusted: () => options.trusted ?? true },
      confirm: {
        confirm: (request) => {
          asked.push(request);
          return Promise.resolve(options.approve ?? false);
        },
      },
      env: envWithPath([outsideBin]),
    });
    return { policy, asked };
  }

  it('prepares an allowlisted command with an absolute launcher and shell: false semantics', async () => {
    const { policy, asked } = await policyWith();
    const prepared = await policy.prepare({ pm: 'npm', verb: 'dev', cwd: 'app' });
    expect(prepared.cwd).toBe(path.join(root, 'app'));
    expect(prepared.tokens).toEqual(['run', 'dev']);
    expect(prepared.script).toEqual({ name: 'dev', body: 'vite', markers: [] });
    expect(asked).toEqual([]);
    expect(path.isAbsolute(prepared.file)).toBe(true);
    if (isWindows) {
      expect(prepared.args).toEqual([
        '/d',
        '/s',
        '/c',
        `""${path.join(outsideBin, 'npm.cmd')}" run dev"`,
      ]);
      expect(prepared.windowsVerbatimArguments).toBe(true);
    } else {
      expect(prepared.file).toBe(path.join(outsideBin, 'npm'));
      expect(prepared.args).toEqual(['run', 'dev']);
    }
  });

  it('refuses an untrusted workspace', async () => {
    const { policy } = await policyWith({ trusted: false });
    await expectViolation(policy.prepare({ pm: 'npm', verb: 'dev', cwd: 'app' }), 'workspace_untrusted');
    await expectViolation(policy.assertTrusted(), 'workspace_untrusted');
    await (await policyWith()).policy.assertTrusted();
  });

  it.runIf(isWindows)('pins the interpreter of an opaque .cmd shim to a verified external node', async () => {
    const { policy } = await policyWith();
    const prepared = await policy.prepare({ pm: 'npm', verb: 'dev', cwd: 'app' });
    expect(prepared.launcher.kind).toBe('cmd-shim');
    if (prepared.launcher.kind !== 'cmd-shim') return;
    const node = prepared.launcher.interpreter;
    expect(node).toBeDefined();
    if (node === undefined) return;
    expect(path.isAbsolute(node)).toBe(true);
    expect(node.startsWith(root)).toBe(false);
    // cmd.exe must not look up a bare `node` in the project directory, and finds this one first.
    expect(prepared.env?.['NoDefaultCurrentDirectoryInExePath']).toBe('1');
    const entries = (prepared.env?.['PATH'] ?? '').split(';');
    expect(entries[0]).toBe(path.dirname(node));
    expect(entries.some((entry) => entry === '.' || !path.isAbsolute(entry))).toBe(false);
  });

  it('refuses unknown verbs, managers, scripts and invalid script names', async () => {
    const { policy } = await policyWith();
    await expectViolation(
      policy.prepare({ pm: 'npm', verb: 'exec' as CommandVerb, cwd: 'app' }),
      'invalid_command',
    );
    await expectViolation(
      policy.prepare({ pm: 'npx' as 'npm', verb: 'dev', cwd: 'app' }),
      'invalid_command',
    );
    await expectViolation(policy.prepare({ pm: 'npm', verb: 'run', cwd: 'app' }), 'invalid_command');
    await expectViolation(
      policy.prepare({ pm: 'npm', verb: 'run', script: 'missing', cwd: 'app' }),
      'script_not_found',
    );
    for (const name of REFUSED_SCRIPT_NAMES) {
      await expectViolation(
        policy.prepare({ pm: 'npm', verb: 'run', script: name, cwd: 'app' }),
        'invalid_script_name',
      );
    }
    await expectViolation(policy.prepare({ pm: 'npm', verb: 'dev', cwd: '..' }), 'outside_workspace');
  });

  it('asks before running a highlighted script and refuses when declined', async () => {
    const declined = await policyWith({ approve: false });
    await expectViolation(
      declined.policy.prepare({ pm: 'npm', verb: 'run', script: 'clean', cwd: 'app' }),
      'script_declined',
    );
    expect(declined.asked).toEqual([
      {
        kind: 'risky-script',
        cwd: path.join(root, 'app'),
        script: 'clean',
        body: 'rm -rf dist && tsc',
        markers: ['rm', '&&'],
      },
    ]);

    const approved = await policyWith({ approve: true });
    const prepared = await approved.policy.prepare({
      pm: 'npm',
      verb: 'run',
      script: 'clean',
      cwd: 'app',
    });
    expect(prepared.tokens).toEqual(['run', 'clean']);
  });

  it('runs install without a script and start with the start script', async () => {
    const { policy } = await policyWith();
    expect((await policy.prepare({ pm: 'npm', verb: 'install', cwd: 'app' })).tokens).toEqual([
      'install',
    ]);
    const start = await policy.prepare({ pm: 'npm', verb: 'start', cwd: 'app' });
    expect(start.tokens).toEqual(['start']);
    expect(start.script?.body).toBe('node server.js');
  });
});
