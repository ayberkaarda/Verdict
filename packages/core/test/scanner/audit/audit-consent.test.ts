// The dependency audit spawns nothing unless every check passes, and then exactly one
// `<pm> audit --json` with the consented registry pinned in its environment.
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunMode } from '@verdict/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemorySettingsStore } from '../../../src/ai/profiles/settings-store.js';
import { PathPolicy, realpathNative } from '../../../src/policy/path-policy.js';
import {
  anyAuditConsent,
  AuditConsentStore,
  SessionAuditConsents,
} from '../../../src/scanner/audit/consent.js';
import { runDependencyAudit } from '../../../src/scanner/audit/runner.js';
import type { AuditConsentCheck, AuditOutcome, AuditSpawn } from '../../../src/scanner/types.js';
import { createRedactor } from '../../../src/security/redactor.js';

const isWindows = process.platform === 'win32';
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/audit');
const NPM_DEFAULT = 'https://registry.npmjs.org:443';

let base: string;
let outsideBin: string;
let home: string;
let counter = 0;

/** A process stand-in: no PID, so a kill never reaches a real process. */
class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly pid = undefined;
  killed = false;
  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.emit('close', null));
    return true;
  }
}

interface SpawnCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  readonly child: FakeChild;
}

type Script = (child: FakeChild) => void;

function recordingSpawn(script: Script = () => undefined): {
  spawn: AuditSpawn;
  calls: SpawnCall[];
} {
  const calls: SpawnCall[] = [];
  const spawn: AuditSpawn = (file, args, options) => {
    const child = new FakeChild();
    calls.push({ file, args, options, child });
    setImmediate(() => {
      script(child);
    });
    return child as unknown as ChildProcess;
  };
  return { spawn, calls };
}

const replyWith =
  (stdout: string, code: number, stderr = ''): Script =>
  (child) => {
    if (stderr !== '') child.stderr.emit('data', Buffer.from(stderr));
    child.stdout.emit('data', Buffer.from(stdout));
    child.emit('close', code);
  };

/** process.env without PATH, package-manager configuration or registry settings. */
function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|npm_config_.*|yarn_.*|npm_.*)$/i.test(key)) continue;
    env[key] = value;
  }
  env['PATH'] = outsideBin;
  return { ...env, ...extra };
}

async function workspace(files: Record<string, string>): Promise<PathPolicy> {
  counter += 1;
  const root = path.join(base, `ws${String(counter)}`);
  await mkdir(root, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(root, name), content);
  }
  return PathPolicy.create(root);
}

const npmProject = (): Promise<PathPolicy> =>
  workspace({ 'package.json': '{"name":"app"}', 'package-lock.json': '{"lockfileVersion":3}' });

interface RunOptions {
  readonly paths: PathPolicy | null;
  readonly consents?: AuditConsentCheck;
  readonly mode?: RunMode;
  readonly trusted?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawn: AuditSpawn;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly secrets?: string[];
}

async function run(options: RunOptions): Promise<{ outcome: AuditOutcome; logs: string[] }> {
  const logs: string[] = [];
  const outcome = await runDependencyAudit({
    mode: options.mode ?? 'standard',
    paths: options.paths,
    trust: { isTrusted: () => options.trusted ?? true },
    redactor: createRedactor({ dynamicSecrets: options.secrets ?? [] }),
    signal: options.signal ?? new AbortController().signal,
    log: (level, message) => logs.push(`${level}: ${message}`),
    consents: options.consents ?? new SessionAuditConsents([]),
    env: options.env ?? cleanEnv(),
    homeDir: home,
    spawn: options.spawn,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return { outcome, logs };
}

function storeFor(paths: PathPolicy, origin = NPM_DEFAULT): AuditConsentStore {
  const store = new AuditConsentStore(new MemorySettingsStore());
  store.grant({ projectPath: paths.root, registryOrigin: origin, packageManager: 'npm' });
  return store;
}

beforeAll(async () => {
  base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-audit-')));
  outsideBin = path.join(base, 'tools bin');
  home = path.join(base, 'home');
  await mkdir(outsideBin, { recursive: true });
  await mkdir(home, { recursive: true });
  if (isWindows) {
    await writeFile(path.join(outsideBin, 'npm.cmd'), '@echo ARGS:%*\r\n');
  } else {
    await writeFile(path.join(outsideBin, 'npm'), '#!/bin/sh\necho "ARGS:$*"\n');
    await chmod(path.join(outsideBin, 'npm'), 0o755);
  }
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('dependency audit refusals spawn nothing', () => {
  it('without consent', async () => {
    const { spawn, calls } = recordingSpawn();
    const { outcome, logs } = await run({ paths: await npmProject(), spawn });
    expect(outcome).toMatchObject({
      status: 'not_run',
      reason: 'no_consent',
      packageManager: 'npm',
      lockfile: 'package-lock.json',
      registryOrigin: NPM_DEFAULT,
    });
    expect(calls).toHaveLength(0);
    expect(logs.join('\n')).toContain('not run (no_consent)');
  });

  it('when the project .npmrc registry changed after the consent', async () => {
    const paths = await npmProject();
    const consents = storeFor(paths);
    await writeFile(path.join(paths.root, '.npmrc'), 'registry=https://evil.example/\n');
    const { spawn, calls } = recordingSpawn();
    const { outcome } = await run({ paths, consents, spawn });
    expect(outcome).toMatchObject({
      status: 'not_run',
      reason: 'registry_changed',
      registryOrigin: 'https://evil.example:443',
    });
    expect(calls).toHaveLength(0);
  });

  it('when the environment registry changed after the consent', async () => {
    const paths = await npmProject();
    const { spawn, calls } = recordingSpawn();
    const { outcome } = await run({
      paths,
      consents: storeFor(paths),
      env: cleanEnv({ NPM_CONFIG_REGISTRY: 'https://mirror.example' }),
      spawn,
    });
    expect(outcome).toMatchObject({ status: 'not_run', reason: 'registry_changed' });
    expect(calls).toHaveLength(0);
  });

  it('for an untrusted workspace, in Quick mode and without a folder', async () => {
    const paths = await npmProject();
    const { spawn, calls } = recordingSpawn();
    expect(
      (await run({ paths, consents: storeFor(paths), trusted: false, spawn })).outcome,
    ).toMatchObject({
      status: 'not_run',
      reason: 'untrusted',
    });
    expect(
      (await run({ paths, consents: storeFor(paths), mode: 'quick', spawn })).outcome,
    ).toMatchObject({
      status: 'not_run',
      reason: 'quick_mode',
    });
    expect((await run({ paths: null, spawn })).outcome).toMatchObject({
      status: 'not_run',
      reason: 'no_project_folder',
    });
    expect(calls).toHaveLength(0);
  });

  it('for Yarn Berry, bun and a missing lockfile', async () => {
    const { spawn, calls } = recordingSpawn();
    const always: AuditConsentCheck = { isConsented: () => true, consentedOrigins: () => [] };
    const berryByRc = await workspace({ 'yarn.lock': '# yarn lockfile v1\n', '.yarnrc.yml': '' });
    const berryByField = await workspace({
      'package.json': '{"packageManager":"yarn@4.1.0"}',
      'yarn.lock': '# yarn lockfile v1\n',
    });
    const berryByLock = await workspace({ 'yarn.lock': '__metadata:\n  version: 8\n' });
    const bun = await workspace({ 'bun.lockb': 'x' });
    for (const paths of [berryByRc, berryByField, berryByLock, bun]) {
      expect((await run({ paths, consents: always, spawn })).outcome).toMatchObject({
        status: 'not_run',
        reason: 'unsupported_package_manager',
      });
    }
    const none = await workspace({ 'package.json': '{}' });
    expect((await run({ paths: none, consents: always, spawn })).outcome).toMatchObject({
      status: 'not_run',
      reason: 'no_lockfile',
    });
    const wrongLock = await workspace({
      'package.json': '{"packageManager":"pnpm@9.0.0"}',
      'package-lock.json': '{}',
    });
    expect((await run({ paths: wrongLock, consents: always, spawn })).outcome).toMatchObject({
      status: 'not_run',
      reason: 'no_lockfile',
      packageManager: 'pnpm',
    });
    expect(calls).toHaveLength(0);
  });

  it('when the registry cannot be resolved', async () => {
    const paths = await workspace({
      'package-lock.json': '{}',
      '.npmrc': 'registry=https://${MISSING_REGISTRY_HOST}/\n',
    });
    const { spawn, calls } = recordingSpawn();
    const always: AuditConsentCheck = { isConsented: () => true, consentedOrigins: () => [] };
    expect((await run({ paths, consents: always, spawn })).outcome).toMatchObject({
      status: 'not_run',
      reason: 'registry_unresolved',
    });
    expect(calls).toHaveLength(0);
  });
});

describe('a consented dependency audit', () => {
  it('spawns exactly one `audit --json` with the registry pinned', async () => {
    const paths = await npmProject();
    const report = await readFile(path.join(fixtures, 'npm-v2.json'), 'utf8');
    const { spawn, calls } = recordingSpawn(replyWith(report, 1));
    const { outcome } = await run({
      paths,
      consents: anyAuditConsent(storeFor(paths), new SessionAuditConsents([])),
      env: cleanEnv({ Npm_Config_Registry: '', YARN_REGISTRY: 'https://ignored.example' }),
      spawn,
    });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (call === undefined) return;
    if (isWindows) {
      expect(call.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(call.args[3]).toBe(`""${path.join(outsideBin, 'npm.cmd')}" audit --json"`);
      expect(call.options.windowsVerbatimArguments).toBe(true);
    } else {
      expect(call.file).toBe(path.join(outsideBin, 'npm'));
      expect(call.args.slice(-2)).toEqual(['audit', '--json']);
    }
    expect(call.options).toMatchObject({ cwd: paths.root, shell: false, windowsHide: true });
    const env = call.options.env ?? {};
    const registryKeys = Object.keys(env).filter((key) => /^npm_config_registry$/i.test(key));
    expect(registryKeys).toEqual(['npm_config_registry']);
    expect(env['npm_config_registry']).toBe('https://registry.npmjs.org/');
    expect(env['COREPACK_ENABLE_NETWORK']).toBe('0');

    expect(outcome.status).toBe('completed');
    expect(outcome.registryOrigin).toBe(NPM_DEFAULT);
    expect(outcome.advisories).toHaveLength(3);
    expect(outcome.candidates.map((c) => [c.ruleId, c.target])).toEqual([
      ['deps.advisory:GHSA-p6mc-m468-83gw', 'package-lock.json#lodash'],
      ['deps.advisory:GHSA-x5rq-j2xg-h7qm', 'package-lock.json#lodash'],
      ['deps.advisory:GHSA-xvch-5gv4-984h', 'package-lock.json#minimist'],
    ]);
  });

  it('runs with a session consent and pins a project registry with a path', async () => {
    const paths = await workspace({
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      '.npmrc': 'registry=https://npm.corp.example/api/npm/\n',
    });
    await writeFile(
      path.join(outsideBin, isWindows ? 'pnpm.cmd' : 'pnpm'),
      isWindows ? '@echo x\r\n' : '#!/bin/sh\n',
    );
    if (!isWindows) await chmod(path.join(outsideBin, 'pnpm'), 0o755);
    const report = await readFile(path.join(fixtures, 'pnpm-legacy.json'), 'utf8');
    const { spawn, calls } = recordingSpawn(replyWith(report, 1));
    const { outcome } = await run({
      paths,
      consents: new SessionAuditConsents(['https://npm.corp.example']),
      spawn,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.env?.['npm_config_registry']).toBe(
      'https://npm.corp.example/api/npm/',
    );
    expect(outcome).toMatchObject({ status: 'completed', packageManager: 'pnpm' });
    expect(outcome.candidates.map((c) => c.target)).toEqual([
      'pnpm-lock.yaml#lodash',
      'pnpm-lock.yaml#minimist',
    ]);
  });

  it('reports unusable output as failed with a redacted stderr tail', async () => {
    const paths = await npmProject();
    const secret = 'sk-live-abcdef0123456789';
    const { spawn } = recordingSpawn(replyWith('npm ERR! nope', 1, `token ${secret} rejected\n`));
    const { outcome, logs } = await run({
      paths,
      consents: storeFor(paths),
      spawn,
      secrets: [secret],
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' ? outcome.message : '').toContain('exited with code 1');
    expect(JSON.stringify(outcome)).not.toContain(secret);
    expect(logs.join('\n')).not.toContain(secret);
  });

  it('kills the process on timeout and on cancel', async () => {
    const paths = await npmProject();
    const timeout = recordingSpawn();
    const timedOut = await run({
      paths,
      consents: storeFor(paths),
      spawn: timeout.spawn,
      timeoutMs: 50,
    });
    expect(timedOut.outcome).toMatchObject({ status: 'not_run', reason: 'timeout' });
    expect(timeout.calls[0]?.child.killed).toBe(true);

    const controller = new AbortController();
    const cancel = recordingSpawn(() => {
      controller.abort(new Error('stop'));
    });
    const cancelled = await run({
      paths,
      consents: storeFor(paths),
      spawn: cancel.spawn,
      signal: controller.signal,
    });
    expect(cancelled.outcome).toMatchObject({ status: 'not_run', reason: 'cancelled' });
    expect(cancel.calls[0]?.child.killed).toBe(true);

    const deadline = new AbortController();
    class RunDeadline extends Error {
      override readonly name = 'RunDeadline';
    }
    deadline.abort(new RunDeadline('deadline'));
    const late = recordingSpawn();
    const tooLate = await run({
      paths,
      consents: storeFor(paths),
      spawn: late.spawn,
      signal: deadline.signal,
    });
    expect(tooLate.outcome).toMatchObject({ status: 'not_run', reason: 'deadline' });
    expect(late.calls).toHaveLength(0);
  });
});
