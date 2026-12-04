// Regression tests for listener ownership, reuse identification, trust order and the launch gate.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CommandPolicy,
  PathPolicy,
  realpathNative,
  type ConfirmationPort,
  type ConfirmationRequest,
} from '../../src/policy/index.js';
import {
  AppLauncher,
  createProcessTable,
  powershellExe,
  ProcessTracker,
  systemSignaller,
  type ListenerInfo,
  type LaunchServiceInput,
  type OwnedProcess,
  type ProcessInfo,
  type ProcessTable,
} from '../../src/process/index.js';
import { envWithPathFirst, fixture, healthCheck, redactSecret, waitFor } from './helpers.js';

const execFileAsync = promisify(execFile);
const supported = process.platform === 'win32' || process.platform === 'linux';
const isWindows = process.platform === 'win32';

let table: ProcessTable;
let base: string;
let root: string;
let fakeBin: string;
const externals: ChildProcess[] = [];

const devScript = (body: string): string => JSON.stringify({ scripts: { dev: body } });

async function writeApp(name: string, files: Record<string, string>): Promise<void> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) await writeFile(path.join(dir, file), content);
}

/** True if this host can listen on the IPv6 loopback. */
function ipv6Loopback(): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => {
      resolve(false);
    });
    server.listen(0, '::1', () => {
      server.close(() => {
        resolve(true);
      });
    });
  });
}

const hasIpv6 = supported && (await ipv6Loopback());

beforeAll(async () => {
  base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-safety-')));
  root = path.join(base, 'ws');
  fakeBin = path.join(base, 'pm-bin');
  await mkdir(fakeBin, { recursive: true });
  await writeApp('web', { 'package.json': devScript('node server.mjs') });
  await copyFile(fixture('server.mjs'), path.join(root, 'web', 'server.mjs'));
  await writeApp('idle', {
    'package.json': devScript('node idle.mjs'),
    'idle.mjs': 'setInterval(() => undefined, 1000);\n',
  });
  await writeApp('unadopted', {
    'package.json': devScript('node unadopted-idle.mjs'),
    'unadopted-idle.mjs': 'setInterval(() => undefined, 1000);\n',
  });
  await writeApp('risky', {
    'package.json': devScript('node idle.mjs || exit 1'),
    'idle.mjs': 'setInterval(() => undefined, 1000);\n',
  });
  await mkdir(path.join(base, 'elsewhere'), { recursive: true });
  await copyFile(fixture('server.mjs'), path.join(base, 'elsewhere', 'server.mjs'));
  await writeFile(
    path.join(base, 'elsewhere', 'v6.mjs'),
    [
      "import { createServer } from 'node:http';",
      'const server = createServer((request, response) => {',
      "  console.log('HIT');",
      "  response.end('foreign');",
      '});',
      "server.listen(0, '::1', () => console.log(`PORT ${server.address().port}`));",
      '',
    ].join('\n'),
  );
  if (isWindows) {
    await writeFile(
      path.join(fakeBin, 'npm.cmd'),
      `@"${process.execPath}" "${fixture('fake-pm.mjs')}" %*\r\n`,
    );
  } else {
    const shim = path.join(fakeBin, 'npm');
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${fixture('fake-pm.mjs')}" "$@"\n`);
    await chmod(shim, 0o755);
  }
  if (supported) table = createProcessTable();
});

afterAll(async () => {
  for (const child of externals) child.kill();
  if (supported) await table.dispose();
  // Killed processes can hold their working directory for a moment after they exit.
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

interface Options {
  approve?: boolean;
  trusted?: boolean;
  timeoutMs?: number;
  tracker?: ProcessTracker;
  table?: ProcessTable;
  confirm?: (request: ConfirmationRequest) => Promise<boolean>;
}

async function harness(options: Options = {}): Promise<{
  launcher: AppLauncher;
  asked: ConfirmationRequest[];
}> {
  const asked: ConfirmationRequest[] = [];
  const confirm: ConfirmationPort = {
    confirm: (request) => {
      asked.push(request);
      return options.confirm?.(request) ?? Promise.resolve(options.approve ?? false);
    },
  };
  const commandPolicy = new CommandPolicy({
    paths: await PathPolicy.create(root),
    trust: { isTrusted: () => options.trusted ?? true },
    confirm,
    env: envWithPathFirst(fakeBin),
  });
  const launcher = new AppLauncher({
    commandPolicy,
    table: options.table ?? table,
    ...(options.tracker === undefined ? {} : { tracker: options.tracker }),
    redact: redactSecret,
    healthCheck,
    confirm,
    timeoutMs: options.timeoutMs ?? 20_000,
    pollIntervalMs: 250,
  });
  return { launcher, asked };
}

const devService = (name: string, expectedPort?: number): LaunchServiceInput => ({
  name,
  cwd: name,
  command: { pm: 'npm', verb: 'dev' },
  healthPath: '/',
  ...(expectedPort === undefined ? {} : { expectedPort }),
});

/** Starts a node script outside Verdict's control and resolves the port it prints. */
async function startExternal(
  args: readonly string[],
  pattern = /localhost:(\d+)/,
): Promise<{ child: ChildProcess; port: number; output: () => string }> {
  const child = spawn(process.execPath, [...args], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  externals.push(child);
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => (text += chunk));
  const port = await waitFor(
    () => {
      const match = pattern.exec(text);
      return match?.[1] === undefined ? undefined : Number(match[1]);
    },
    10_000,
    'the external server',
  );
  return { child, port, output: () => text };
}

/** PIDs of running processes whose command line contains `marker`. */
async function processesRunning(marker: string): Promise<number[]> {
  if (isWindows) {
    // The query's own powershell.exe carries the marker too.
    const query =
      `Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${marker}%' AND Name <> 'powershell.exe'" | ` +
      'ForEach-Object { $_.ProcessId }';
    const { stdout } = await execFileAsync(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-Command', query],
      { windowsHide: true },
    );
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^\d+$/.test(line))
      .map(Number);
  }
  const pids: number[] = [];
  for (const info of await table.snapshot()) {
    if (info.pid === process.pid) continue;
    const line = await table.commandLine(info.pid).catch(() => undefined);
    if (line?.includes(marker) === true) pids.push(info.pid);
  }
  return pids;
}

/** Test cleanup for a process tree the code under test failed to stop. */
async function killLeftover(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  try {
    if (isWindows) await systemSignaller.killTree(pid);
    else systemSignaller.killGroup(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

describe.runIf(supported)('AppLauncher safety', () => {
  it.runIf(hasIpv6)(
    'refuses a port that a foreign process also serves on the other address family',
    async () => {
      const foreign = await startExternal([path.join(base, 'elsewhere', 'v6.mjs')], /PORT (\d+)/);
      await writeApp('v4', {
        'package.json': devScript(`node v4.mjs ${String(foreign.port)}`),
        'v4.mjs': [
          "import { createServer } from 'node:http';",
          'const port = Number(process.argv[2]);',
          "createServer((request, response) => response.end('owned')).listen(port, '127.0.0.1', () =>",
          '  console.log(`  Local:   http://127.0.0.1:${port}/`),',
          ');',
          '',
        ].join('\n'),
      });
      const { launcher } = await harness({ timeoutMs: 15_000 });
      const result = await launcher.launch({ services: [devService('v4')] });
      const report = await launcher.teardown();

      expect(result.services[0]?.status).toBe('failed');
      expect(result.services[0]?.error).toMatch(/not started by Verdict/);
      expect(result.services[0]?.origin).toBeUndefined();
      expect(foreign.output()).not.toContain('HIT');
      expect(report.survivors).toEqual([]);
      expect(foreign.child.exitCode).toBeNull();
    },
    60_000,
  );

  it('does not identify a listener whose command line names the workspace only as an argument', async () => {
    const external = await startExternal([path.join(base, 'elsewhere', 'server.mjs'), root]);
    const { launcher, asked } = await harness({ approve: false });
    const result = await launcher.launch({ services: [devService('web', external.port)] });
    await launcher.teardown();
    expect(result.services[0]?.status).toBe('failed');
    expect(asked.map((request) => request.kind)).toEqual(['reuse-listener']);
    expect(external.child.exitCode).toBeNull();
  }, 60_000);

  it('checks workspace trust before discovering or reusing a listener', async () => {
    const external = await startExternal([path.join(root, 'web', 'server.mjs')]);
    const { launcher, asked } = await harness({ trusted: false });
    const result = await launcher.launch({ services: [devService('web', external.port)] });
    await launcher.teardown();
    expect(result.services[0]?.status).toBe('failed');
    expect(result.services[0]?.error).toMatch(/trusted workspace/);
    expect(result.services[0]?.origin).toBeUndefined();
    expect(asked).toEqual([]);
  }, 60_000);

  it('never spawns after teardown started during a pending confirmation', async () => {
    const holder: { launcher?: AppLauncher; tornDown?: Promise<unknown> | undefined } = {};
    const built = await harness({
      confirm: (request) => {
        if (request.kind === 'risky-script') holder.tornDown = holder.launcher?.teardown();
        return Promise.resolve(true);
      },
    });
    holder.launcher = built.launcher;
    const result = await built.launcher.launch({ services: [devService('risky')] });
    await holder.tornDown;
    const pid = result.services[0]?.pid;
    await killLeftover(pid);
    expect(built.asked.map((request) => request.kind)).toEqual(['risky-script']);
    expect(result.services[0]?.status).toBe('failed');
    expect(result.services[0]?.error).toMatch(/torn down/);
    expect(pid).toBeUndefined();
  }, 60_000);

  it('kills a spawned child whose adoption fails', async () => {
    class RefusingTracker extends ProcessTracker {
      override adopt(): Promise<OwnedProcess | undefined> {
        return Promise.reject(new Error('process tracker is already torn down'));
      }
    }
    const tracker = new RefusingTracker({ table });
    const { launcher } = await harness({ tracker });
    const result = await launcher.launch({ services: [devService('unadopted')] });
    const pid = result.services[0]?.pid;
    try {
      expect(result.services[0]?.status).toBe('failed');
      expect(pid).toBeDefined();
      if (pid === undefined) return;
      await waitFor(
        async () => ((await table.get(pid).catch(() => undefined)) === undefined ? true : undefined),
        5000,
        'the unadopted child to be stopped',
      );
      // No descendant may escape the kill while the child was still starting up.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await processesRunning('unadopted-idle.mjs')).toEqual([]);
    } finally {
      await killLeftover(pid);
      for (const leftover of await processesRunning('unadopted-idle.mjs')) {
        if (isWindows) await killLeftover(leftover);
        else systemSignaller.kill(leftover, 'SIGKILL');
      }
      await launcher.teardown();
    }
  }, 60_000);
});

/** A scripted table for reuse decisions; no real process is involved. */
class ScriptedTable implements ProcessTable {
  listenerList: ListenerInfo[] = [];
  processes = new Map<number, ProcessInfo>();
  args = new Map<number, string[]>();

  snapshot(): Promise<ProcessInfo[]> {
    return Promise.resolve([...this.processes.values()]);
  }
  get(pid: number): Promise<ProcessInfo | undefined> {
    return Promise.resolve(this.processes.get(pid));
  }
  listeners(): Promise<ListenerInfo[]> {
    return Promise.resolve([...this.listenerList]);
  }
  commandLine(pid: number): Promise<string | undefined> {
    return Promise.resolve(this.args.get(pid)?.join(' '));
  }
  commandArgs(pid: number): Promise<string[] | undefined> {
    return Promise.resolve(this.args.get(pid));
  }
  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

describe('AppLauncher reuse confirmation', () => {
  it('rechecks the listener after confirmation and refuses one that changed', async () => {
    const scripted = new ScriptedTable();
    scripted.listenerList = [{ port: 4000, pid: 50, address: '127.0.0.1', family: 4 }];
    scripted.processes.set(50, { pid: 50, ppid: 1, startTime: '1' });
    scripted.args.set(50, [process.execPath, path.join(base, 'elsewhere', 'server.mjs')]);
    const { launcher, asked } = await harness({
      table: scripted,
      confirm: () => {
        // While the user decides, PID 50 exits and is reused by another listener.
        scripted.processes.set(50, { pid: 50, ppid: 1, startTime: '2' });
        return Promise.resolve(true);
      },
    });
    const result = await launcher.launch({ services: [devService('web', 4000)] });
    await launcher.teardown();
    expect(asked.map((request) => request.kind)).toEqual(['reuse-listener']);
    expect(result.services[0]?.status).toBe('failed');
    expect(result.services[0]?.error).toMatch(/changed/);
  });
});
