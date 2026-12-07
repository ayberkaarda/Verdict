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
import {
  assertAuditLauncher,
  AUDIT_STDERR_KEEP_CHARS,
  runDependencyAudit,
  type AuditRunnerHooks,
} from '../../../src/scanner/audit/runner.js';
import type { WorkspaceTrustCheck } from '../../../src/policy/command-policy.js';
import type { AuditConsentCheck, AuditOutcome, AuditSpawn } from '../../../src/scanner/types.js';
import { createRedactor } from '../../../src/security/redactor.js';

const isWindows = process.platform === 'win32';
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/audit');
const NPM_DEFAULT = 'https://registry.npmjs.org:443';

let base: string;
let outsideBin: string;
let home: string;
let counter = 0;

/**
 * A process stand-in. Without a PID a kill never reaches a real process; a test that sets one
 * also injects the tree kill.
 */
class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  pid: number | undefined = undefined;
  killed = false;
  readonly events: string[] = [];
  kill(): boolean {
    this.killed = true;
    this.events.push('parent-kill');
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
  readonly trust?: WorkspaceTrustCheck;
  readonly hooks?: AuditRunnerHooks;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawn: AuditSpawn;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly secrets?: string[];
}

async function run(options: RunOptions): Promise<{ outcome: AuditOutcome; logs: string[] }> {
  const logs: string[] = [];
  const outcome = await runDependencyAudit(
    {
      mode: options.mode ?? 'standard',
      paths: options.paths,
      trust: options.trust ?? { isTrusted: () => options.trusted ?? true },
      redactor: createRedactor({ dynamicSecrets: options.secrets ?? [] }),
      signal: options.signal ?? new AbortController().signal,
      log: (level, message) => logs.push(`${level}: ${message}`),
      consents: options.consents ?? new SessionAuditConsents([]),
      env: options.env ?? cleanEnv(),
      homeDir: home,
      spawn: options.spawn,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    },
    options.hooks,
  );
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
  it('drops invalid advisory IDs and logs their count without including registry text', async () => {
    const paths = await npmProject();
    const hostile = 'malicious-id\u001b[2K';
    const ids = [hostile, 'CVE-2026-1234\n', 'CVE-2026-4321', 'GHSA-p6mc-m468-83gw', 42];
    const stdout = JSON.stringify({
      advisories: Object.fromEntries(
        ids.map((id, index) => [String(index), { id, module_name: 'example', severity: 'high' }]),
      ),
    });
    const { spawn } = recordingSpawn(replyWith(stdout, 1));
    const { outcome, logs } = await run({ paths, spawn, consents: storeFor(paths) });
    expect(outcome.status).toBe('completed');
    expect(outcome.candidates.map(({ ruleId }) => ruleId).sort()).toEqual([
      'deps.advisory:42',
      'deps.advisory:CVE-2026-4321',
      'deps.advisory:GHSA-p6mc-m468-83gw',
    ]);
    expect(logs).toContain(
      'warn: dependency audit dropped 2 advisory ID(s) with an invalid format',
    );
    expect(logs.join('\n')).not.toContain('malicious-id');
  }, 10_000);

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

describe('dependency audit hardening', () => {
  const always: AuditConsentCheck = { isConsented: () => true, consentedOrigins: () => [] };

  it('passes only allowlisted variables and the fixed flags to the child', async () => {
    const paths = await npmProject();
    const { spawn, calls } = recordingSpawn(
      replyWith('{"auditReportVersion":2,"vulnerabilities":{}}', 0),
    );
    await run({
      paths,
      consents: storeFor(paths),
      env: cleanEnv({
        OPENAI_API_KEY: 'sk-seeded-secret-value',
        VERDICT_TEST_PASSWORD: 'hunter2',
        NODE_OPTIONS: '--require ./evil.js',
        npm_config_script_shell: 'evil',
      }),
      spawn,
    });
    expect(calls).toHaveLength(1);
    const env = calls[0]?.options.env ?? {};
    const keys = Object.keys(env).map((key) => key.toLowerCase());
    expect(keys).not.toContain('openai_api_key');
    expect(keys).not.toContain('verdict_test_password');
    expect(keys).not.toContain('node_options');
    expect(keys).not.toContain('npm_config_script_shell');
    expect(JSON.stringify(env)).not.toContain('sk-seeded-secret-value');
    expect(env['YARN_IGNORE_PATH']).toBe('1');
    expect(env['npm_config_manage_package_manager_versions']).toBe('false');
    expect(env['COREPACK_ENABLE_NETWORK']).toBe('0');
    expect(keys).toContain('path');
  });

  it('does not audit Yarn classic against a custom registry', async () => {
    const paths = await workspace({
      'yarn.lock': '# yarn lockfile v1\n',
      '.yarnrc': 'registry "https://mirror.example"\n',
    });
    const { spawn, calls } = recordingSpawn();
    const { outcome, logs } = await run({ paths, consents: always, spawn });
    expect(outcome).toMatchObject({ status: 'not_run', reason: 'registry_unresolved' });
    expect(logs.join('\n')).toContain('registry.yarnpkg.com');
    expect(calls).toHaveLength(0);
  });

  it('spawns nothing when the consent is revoked while the launcher is prepared', async () => {
    const paths = await npmProject();
    const store = storeFor(paths);
    let trustCalls = 0;
    const trust: WorkspaceTrustCheck = {
      isTrusted: () => {
        trustCalls += 1;
        // The second check is CommandPolicy.prepareAudit's: revoke during it.
        if (trustCalls === 2) store.revoke(paths.root);
        return true;
      },
    };
    const { spawn, calls } = recordingSpawn();
    const { outcome } = await run({ paths, consents: store, trust, spawn });
    expect(outcome).toMatchObject({ status: 'not_run', reason: 'no_consent' });
    expect(calls).toHaveLength(0);
  });

  it('spawns nothing when trust is revoked while the launcher is prepared', async () => {
    const paths = await npmProject();
    let trustCalls = 0;
    const trust: WorkspaceTrustCheck = {
      isTrusted: () => {
        trustCalls += 1;
        return trustCalls < 3;
      },
    };
    const { spawn, calls } = recordingSpawn();
    const { outcome } = await run({ paths, consents: storeFor(paths), trust, spawn });
    expect(outcome).toMatchObject({ status: 'not_run', reason: 'untrusted' });
    expect(calls).toHaveLength(0);
  });

  it('finishes the tree kill before killing the parent and before reporting', async () => {
    const paths = await npmProject();
    let child: FakeChild | undefined;
    const { spawn } = recordingSpawn((spawned) => {
      child = spawned;
    });
    const withPid: AuditSpawn = (file, args, options) => {
      const process = spawn(file, args, options) as unknown as FakeChild;
      process.pid = 424242;
      return process as unknown as ChildProcess;
    };
    const order: string[] = [];
    const hooks: AuditRunnerHooks = {
      killTree: async (pid) => {
        order.push(`tree-start:${String(pid)}`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push('tree-done');
      },
    };
    const { outcome } = await run({
      paths,
      consents: storeFor(paths),
      spawn: withPid,
      timeoutMs: 20,
      hooks,
    });
    order.push('reported');
    expect(outcome).toMatchObject({ status: 'not_run', reason: 'timeout' });
    expect(child?.events).toEqual(['parent-kill']);
    expect(order).toEqual(['tree-start:424242', 'tree-done', 'reported']);

    // A tree kill that already closed the process leaves no parent kill to do.
    const second = recordingSpawn();
    const closing: AuditSpawn = (file, args, options) => {
      const process = second.spawn(file, args, options) as unknown as FakeChild;
      process.pid = 434343;
      return process as unknown as ChildProcess;
    };
    const closed = await run({
      paths,
      consents: storeFor(paths),
      spawn: closing,
      timeoutMs: 20,
      hooks: {
        killTree: () => {
          second.calls[0]?.child.emit('close', null);
          return Promise.resolve();
        },
      },
    });
    expect(closed.outcome).toMatchObject({ status: 'not_run', reason: 'timeout' });
    expect(second.calls[0]?.child.events).toEqual([]);
  });

  it('redacts stderr before cutting the kept tail', async () => {
    const paths = await npmProject();
    const secret = 'sk-live-Zq8Xv3Lp0Rt7Wn2Ks5Yb9Hc4';
    // The raw stream would be cut inside the secret: the part after the cut fills the window.
    const tail = 'z'.repeat(AUDIT_STDERR_KEEP_CHARS - 12) + '\n';
    const before = 'y'.repeat(100);
    const script: Script = (child) => {
      child.stderr.emit('data', Buffer.from(`${before}${secret.slice(0, 15)}`));
      child.stderr.emit('data', Buffer.from(`${secret.slice(15)}\n${tail}`));
      child.stdout.emit('data', Buffer.from('not json'));
      child.emit('close', 1);
    };
    const { spawn } = recordingSpawn(script);
    const { outcome, logs } = await run({
      paths,
      consents: storeFor(paths),
      spawn,
      secrets: [secret],
    });
    expect(outcome.status).toBe('failed');
    const text = JSON.stringify(outcome) + logs.join('\n');
    for (let start = 0; start + 6 <= secret.length; start += 1) {
      expect(text).not.toContain(secret.slice(start, start + 6));
    }
  });

  it('refuses a launcher other than the resolved package manager', () => {
    const corepack = path.join(base, 'node', 'node_modules', 'corepack', 'dist', 'pnpm.js');
    const node = path.join(base, 'node', 'node');
    const prepared = {
      file: node,
      args: [corepack, 'audit', '--json'],
      windowsVerbatimArguments: false,
      cwd: base,
      launcher: { kind: 'node-entry', pm: 'pnpm', shimPath: corepack, node, entry: corepack },
      tokens: ['audit', '--json'],
      display: '',
      script: undefined,
    } as const;
    // corepack is fine with its own default version, not with one package.json selects.
    expect(() => {
      assertAuditLauncher(prepared, {}, false);
    }).not.toThrow();
    expect(() => {
      assertAuditLauncher(prepared, {}, true);
    }).toThrow(/corepack/);
    expect(() => {
      assertAuditLauncher({ ...prepared, file: path.join(base, 'other-node') }, {}, false);
    }).toThrow(/not the resolved package manager/);
  });
});
