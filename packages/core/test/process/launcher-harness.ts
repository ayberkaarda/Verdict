// Shared workspace and launcher harness for the AppLauncher tests (functional and timing).

import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import {
  CommandPolicy,
  PathPolicy,
  realpathNative,
  type ConfirmationRequest,
} from '../../src/policy/index.js';
import {
  AppLauncher,
  createProcessTable,
  type LaunchPlanInput,
  type OutputLine,
  type ProcessTable,
  type ServiceStatusEvent,
} from '../../src/process/index.js';
import { envWithPathFirst, fixture, healthCheck, redactSecret, waitFor } from './helpers.js';

export const supported = process.platform === 'win32' || process.platform === 'linux';
const isWindows = process.platform === 'win32';

export interface Harness {
  launcher: AppLauncher;
  events: ServiceStatusEvent[];
  output: { service: string; line: OutputLine }[];
  asked: ConfirmationRequest[];
}

export interface LauncherWorkspace {
  /** Temporary directory holding the workspace and an unrelated `elsewhere` folder. */
  readonly base: () => string;
  readonly harness: (options?: { approve?: boolean; timeoutMs?: number }) => Promise<Harness>;
  /** Starts `server.mjs` outside Verdict's control and resolves its port. */
  readonly startExternal: (script: string) => Promise<{ child: ChildProcess; port: number }>;
}

export const devService = (
  name: string,
  expectedPort?: number,
): LaunchPlanInput['services'][number] => ({
  name,
  cwd: name,
  command: { pm: 'npm', verb: 'dev' },
  healthPath: '/',
  ...(expectedPort === undefined ? {} : { expectedPort }),
});

/**
 * Registers hooks that build a workspace with the apps `web`, `api` (listening servers), `idle`
 * (never listens) and `crash` (exits with code 3), launched through a fake `npm` outside it.
 */
export function useLauncherWorkspace(): LauncherWorkspace {
  let table: ProcessTable;
  let base: string;
  let root: string;
  let fakeBin: string;
  const externals: ChildProcess[] = [];

  async function writeApp(name: string, files: Record<string, string>): Promise<void> {
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(dir, file), content);
    }
  }

  beforeAll(async () => {
    base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-launch-')));
    root = path.join(base, 'ws');
    fakeBin = path.join(base, 'pm-bin');
    await mkdir(fakeBin, { recursive: true });
    const devScript = (body: string): string => JSON.stringify({ scripts: { dev: body } });
    for (const app of ['web', 'api']) {
      await writeApp(app, { 'package.json': devScript('node server.mjs') });
      await copyFile(fixture('server.mjs'), path.join(root, app, 'server.mjs'));
    }
    await writeApp('idle', {
      'package.json': devScript('node idle.mjs'),
      'idle.mjs': 'setInterval(() => undefined, 1000);\n',
    });
    await writeApp('crash', {
      'package.json': devScript('node crash.mjs'),
      'crash.mjs': 'console.error("boom");\nprocess.exit(3);\n',
    });
    await mkdir(path.join(base, 'elsewhere'), { recursive: true });
    await copyFile(fixture('server.mjs'), path.join(base, 'elsewhere', 'server.mjs'));

    // A package manager outside the workspace. On Windows it is an opaque .cmd shim, so launches go
    // through the serialised cmd.exe command line.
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

  async function harness(options: { approve?: boolean; timeoutMs?: number } = {}): Promise<Harness> {
    const events: ServiceStatusEvent[] = [];
    const output: Harness['output'] = [];
    const asked: ConfirmationRequest[] = [];
    const confirm = {
      confirm: (request: ConfirmationRequest) => {
        asked.push(request);
        return Promise.resolve(options.approve ?? false);
      },
    };
    const commandPolicy = new CommandPolicy({
      paths: await PathPolicy.create(root),
      trust: { isTrusted: () => true },
      confirm,
      env: envWithPathFirst(fakeBin),
    });
    const launcher = new AppLauncher({
      commandPolicy,
      table,
      redact: redactSecret,
      healthCheck,
      confirm,
      timeoutMs: options.timeoutMs ?? 30_000,
      pollIntervalMs: 250,
      onStatus: (event) => events.push(event),
      onOutput: (service, line) => output.push({ service, line }),
    });
    return { launcher, events, output, asked };
  }

  async function startExternal(script: string): Promise<{ child: ChildProcess; port: number }> {
    const child = spawn(process.execPath, [script], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    externals.push(child);
    let text = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (text += chunk));
    const port = await waitFor(
      () => {
        const match = /localhost:(\d+)/.exec(text);
        return match?.[1] === undefined ? undefined : Number(match[1]);
      },
      10_000,
      'the external server',
    );
    return { child, port };
  }

  return { base: () => base, harness, startExternal };
}
