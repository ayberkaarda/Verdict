import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import type { LaunchPlan } from '../../src/project/types.js';
import {
  envWithPathFirst,
  fixture,
  healthCheck,
  isListening,
  redactSecret,
  waitFor,
} from './helpers.js';

// The project module's LaunchPlan must be consumable by the launcher as-is.
export const planFromProject = (plan: LaunchPlan): LaunchPlanInput => plan;

const supported = process.platform === 'win32' || process.platform === 'linux';
const isWindows = process.platform === 'win32';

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

interface Harness {
  launcher: AppLauncher;
  events: ServiceStatusEvent[];
  output: { service: string; line: OutputLine }[];
  asked: ConfirmationRequest[];
}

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

const devService = (name: string, expectedPort?: number): LaunchPlanInput['services'][number] => ({
  name,
  cwd: name,
  command: { pm: 'npm', verb: 'dev' },
  healthPath: '/',
  ...(expectedPort === undefined ? {} : { expectedPort }),
});

/** Starts `server.mjs` outside Verdict's control and resolves its port. */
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

describe.runIf(supported)('AppLauncher', () => {
  it('starts two services in parallel, verifies their ports and tears them down', async () => {
    const { launcher, events, output } = await harness();
    const result = await launcher.launch({ services: [devService('web'), devService('api')] });

    for (const service of result.services) {
      expect(service.status, `${service.name}: ${String(service.error)}`).toBe('up');
      expect(service.origin).toBe(`http://localhost:${String(service.port)}`);
    }
    const [web, api] = result.services;
    expect(web?.port).not.toBe(api?.port);
    expect(events.filter((event) => event.status === 'up').map((event) => event.service).sort()).toEqual([
      'api',
      'web',
    ]);

    // Output is redacted before it is buffered or emitted, and the launch env is applied.
    const lines = web?.output.lines().map((entry) => entry.line) ?? [];
    // The built-in streaming patterns mask it before the caller's line redactor runs.
    expect(lines).toContain('token=[REDACTED:key-value]');
    expect(lines).toContain('env BROWSER=none FORCE_COLOR=0');
    expect(lines.some((line) => /NODE_OPTIONS=.*--enable-source-maps/.test(line))).toBe(true);
    expect(output.some(({ line }) => line.line.includes('SECRET-VALUE'))).toBe(false);

    const ports = result.services.map((service) => service.port ?? 0);
    const report = await launcher.teardown();
    expect(report.survivors).toEqual([]);
    expect(report.busyPorts).toEqual([]);
    for (const port of ports) expect(await isListening(port)).toBe(false);
    expect(report.durationMs).toBeLessThanOrEqual(2000);
  }, 60_000);

  it('fails a service that never listens, or exits, without blocking the others', async () => {
    const { launcher } = await harness({ timeoutMs: 4000 });
    const result = await launcher.launch({
      services: [devService('idle'), devService('crash'), devService('web')],
    });
    const byName = new Map(result.services.map((service) => [service.name, service]));
    expect(byName.get('idle')?.status).toBe('failed');
    expect(byName.get('idle')?.error).toMatch(/did not become ready within 4 s/);
    expect(byName.get('crash')?.status).toBe('failed');
    expect(byName.get('crash')?.error).toMatch(/exited with code 3/);
    expect(byName.get('crash')?.output.tail(5, 'stderr').map((entry) => entry.line)).toContain('boom');
    expect(byName.get('web')?.status).toBe('up');
    const report = await launcher.teardown();
    expect(report.survivors).toEqual([]);
  }, 60_000);

  it('stops waiting on cancel and tears the started tree down within 2 s', async () => {
    const { launcher } = await harness();
    const controller = new AbortController();
    const pending = launcher.launch({ services: [devService('idle')] }, controller.signal);
    await waitFor(() => (launcher.tracker.owned().length > 1 ? true : undefined), 10_000, 'the tree');
    const cancelledAt = Date.now();
    controller.abort();
    const result = await pending;
    const report = await launcher.teardown();
    expect(result.services[0]).toMatchObject({ status: 'failed', error: 'cancelled' });
    expect(report.survivors).toEqual([]);
    expect(Date.now() - cancelledAt).toBeLessThanOrEqual(2000);
  }, 60_000);

  it('reuses an identified running server and never stops it', async () => {
    const external = await startExternal(path.join(root, 'web', 'server.mjs'));
    const { launcher, asked } = await harness();
    const result = await launcher.launch({ services: [devService('web', external.port)] });
    expect(result.services[0]).toMatchObject({ status: 'reused', reuse: 'identified' });
    expect(result.services[0]?.pid).toBe(external.child.pid);
    expect(asked).toEqual([]);

    const report = await launcher.teardown();
    expect(report.signalled).toEqual([]);
    expect(external.child.exitCode).toBeNull();
    expect(await isListening(external.port)).toBe(true);
  }, 60_000);

  it('does not reuse an unidentified listener without confirmation', async () => {
    const external = await startExternal(path.join(base, 'elsewhere', 'server.mjs'));

    const declined = await harness({ approve: false });
    const refused = await declined.launcher.launch({ services: [devService('web', external.port)] });
    expect(refused.services[0]?.status).toBe('failed');
    expect(refused.services[0]?.error).toMatch(/cannot identify/);
    expect(refused.services[0]?.command).toBeUndefined();
    expect(declined.asked).toEqual([
      { kind: 'reuse-listener', service: 'web', port: external.port, pid: external.child.pid },
    ]);
    await declined.launcher.teardown();

    const approved = await harness({ approve: true });
    const reused = await approved.launcher.launch({ services: [devService('web', external.port)] });
    expect(reused.services[0]).toMatchObject({ status: 'reused', reuse: 'confirmed' });
    const report = await approved.launcher.teardown();
    expect(report.signalled).toEqual([]);
    expect(external.child.exitCode).toBeNull();
    expect(await isListening(external.port)).toBe(true);
  }, 60_000);
});
