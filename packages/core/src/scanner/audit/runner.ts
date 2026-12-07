// The dependency audit (SPEC §4.4, §11.3): `<pm> audit --json` for a trusted project whose
// resolved registry origin is consented. Every refusal is an outcome, never an exception, and
// nothing is spawned before all checks pass:
//   mode allows the scanner → project folder → trusted → package manager and lockfile → registry
//   → consent for exactly that origin → `CommandPolicy.prepareAudit` → trust and consent again →
//   one synchronous spawn.
// The child gets an allowlisted environment only, with the registry pinned
// (`npm_config_registry`, and `YARN_REGISTRY` for Yarn classic) to the consented one, update
// checks, corepack downloads and project-selected package-manager binaries turned off. It runs
// with `shell: false` and no window, and is killed as a tree on timeout, output overflow, cancel
// or deadline.
//
// Residual risk: the package manager makes its own HTTP requests. Verdict pins where they start,
// but cannot see or stop a redirect, or a request the manager makes on its own, without a proxy.

import { execFile, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { AuditNotRunReason, AuditPackageManager } from '@verdict/shared';
import { systemCmdExe } from '../../policy/command-line.js';
import { declineAll } from '../../policy/confirmation.js';
import { CommandPolicy, type PreparedCommand } from '../../policy/command-policy.js';
import { isPolicyViolation } from '../../policy/errors.js';
import { taskkillExe } from '../../process/process-table.js';
import type { AuditOutcome, AuditRunInput, AuditSpawn } from '../types.js';
import { detectPackageManager } from './package-manager.js';
import { parseAuditOutput } from './parse.js';
import { resolveAuditRegistry } from './registry.js';
import { advisoriesToCandidates } from './to-findings.js';

export const AUDIT_TIMEOUT_MS = 60_000;
export const AUDIT_MAX_STDOUT_BYTES = 20 * 1024 * 1024;
export const AUDIT_STDERR_TAIL_LINES = 20;
/** After a kill, the outcome is reported once the process closed or this much time passed. */
export const AUDIT_KILL_SETTLE_MS = 2_000;
/** Characters of redacted stderr kept for the failure message. */
export const AUDIT_STDERR_KEEP_CHARS = 64 * 1024;
const MESSAGE_MAX = 500;

/** Service name of the audit process in the run's ProcessTracker. */
export const AUDIT_PROCESS_NAME = 'dependency-audit';

interface OutcomeContext {
  readonly packageManager?: AuditPackageManager;
  readonly registryOrigin?: string;
  readonly lockfile?: string;
}

function notRun(reason: AuditNotRunReason, context: OutcomeContext = {}): AuditOutcome {
  return { status: 'not_run', reason, ...context, advisories: [], candidates: [] };
}

function failed(message: string, context: OutcomeContext): AuditOutcome {
  return { status: 'failed', ...context, message, advisories: [], candidates: [] };
}

function abortReason(signal: AbortSignal): 'cancelled' | 'deadline' {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === 'RunDeadline' ? 'deadline' : 'cancelled';
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function cap(value: string): string {
  return value.length > MESSAGE_MAX ? `${value.slice(0, MESSAGE_MAX - 1)}…` : value;
}

/** Sets `name` after removing every other spelling of it (env keys are case-insensitive to npm). */
function setEnv(env: Record<string, string>, name: string, value: string): void {
  for (const key of Object.keys(env)) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- env keys are dynamic
    if (key.toLowerCase() === name.toLowerCase()) delete env[key];
  }
  env[name] = value;
}

/**
 * The only variables the audit inherits: what finds and runs the package manager and its
 * temporary and home folders, plus the configuration-file locations registry resolution read.
 * Everything else (`NODE_OPTIONS`, provider keys, `VERDICT_*`, other `npm_config_*`) is dropped.
 */
export const AUDIT_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'SystemRoot',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'npm_config_userconfig',
  'npm_config_globalconfig',
  'npm_config_prefix',
];

/** Fixed settings of every audit: the registry pin aside, no network and no delegation. */
const AUDIT_ENV_FLAGS: readonly (readonly [string, string])[] = [
  ['npm_config_update_notifier', 'false'],
  ['NO_UPDATE_NOTIFIER', '1'],
  ['COREPACK_ENABLE_NETWORK', '0'],
  ['COREPACK_ENABLE_DOWNLOAD_PROMPT', '0'],
  ['COREPACK_ENABLE_AUTO_PIN', '0'],
  // Yarn classic `yarn-path`, pnpm `manage-package-manager-versions`: no project-chosen binary.
  ['YARN_IGNORE_PATH', '1'],
  ['npm_config_manage_package_manager_versions', 'false'],
  ['FORCE_COLOR', '0'],
  ['NO_COLOR', '1'],
];

/** The audit's environment: the allowlist, the shim pins, the registry pin and the flags. */
export function auditEnvironment(
  base: NodeJS.ProcessEnv,
  prepared: Pick<PreparedCommand, 'env'>,
  pm: AuditPackageManager,
  registryUrl: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  const allowed = new Map(AUDIT_ENV_ALLOWLIST.map((name) => [name.toLowerCase(), name]));
  for (const [key, value] of Object.entries(base)) {
    const name = allowed.get(key.toLowerCase());
    if (name !== undefined && value !== undefined && value !== '') setEnv(env, name, value);
  }
  for (const [key, value] of Object.entries(prepared.env ?? {})) setEnv(env, key, value);
  setEnv(env, 'npm_config_registry', registryUrl);
  if (pm === 'yarn') setEnv(env, 'YARN_REGISTRY', registryUrl);
  for (const [key, value] of AUDIT_ENV_FLAGS) setEnv(env, key, value);
  return env;
}

/**
 * Refuses a launcher that is not the resolved package manager itself: a spawn file that is not
 * the resolved executable, node or `cmd.exe`, or a corepack shim while the project's
 * `packageManager` field would make corepack run a version (or URL) the project chose.
 */
export function assertAuditLauncher(
  prepared: PreparedCommand,
  env: NodeJS.ProcessEnv,
  projectSelectsVersion: boolean,
): void {
  const launcher = prepared.launcher;
  const files = [launcher.shimPath];
  let expected: string;
  switch (launcher.kind) {
    case 'executable':
      files.push(launcher.executable);
      expected = launcher.executable;
      break;
    case 'node-entry':
      files.push(launcher.entry);
      expected = launcher.node;
      break;
    case 'cmd-shim':
      expected = systemCmdExe(env);
      break;
  }
  if (projectSelectsVersion && files.some((file) => /[\\/]corepack[\\/]/i.test(file))) {
    throw new Error(
      'the package manager is managed by corepack and package.json selects its version; ' +
        'install it outside corepack to audit this project',
    );
  }
  if (prepared.file !== expected) {
    throw new Error('the audit launcher is not the resolved package manager');
  }
}

/** Ends a process tree; resolves once the platform's tree kill finished. */
export type AuditTreeKill = (pid: number) => Promise<void>;

/** Test seams of the runner. */
export interface AuditRunnerHooks {
  /** Default: `taskkill /pid <pid> /T /F` on Windows, SIGKILL to the process group on Linux. */
  readonly killTree?: AuditTreeKill;
}

function systemTreeKill(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): AuditTreeKill {
  return (pid) =>
    new Promise<void>((resolve) => {
      if (platform === 'win32') {
        execFile(
          taskkillExe(env),
          ['/pid', String(pid), '/T', '/F'],
          { windowsHide: true, timeout: 10_000 },
          () => {
            resolve();
          },
        );
        return;
      }
      if (platform === 'linux') {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      resolve();
    });
}

/** Last lines of the (already redacted) stderr, for the message of a failed audit. */
function stderrTail(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return lines.slice(-AUDIT_STDERR_TAIL_LINES).join(' | ');
}

/** Runs the dependency audit, or reports why it did not run. Never throws for a refusal. */
export async function runDependencyAudit(
  input: AuditRunInput,
  hooks: AuditRunnerHooks = {},
): Promise<AuditOutcome> {
  const { paths, signal, log } = input;
  const redact = (text: string): string => input.redactor.redact(text);
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const reportNotRun = (reason: AuditNotRunReason, context: OutcomeContext = {}, detail = '') => {
    log(
      'info',
      `Dependency audit not run (${reason})${detail === '' ? '' : `: ${redact(detail)}`}`,
    );
    return notRun(reason, context);
  };

  if (input.mode === 'quick') return notRun('quick_mode');
  if (signal.aborted) return reportNotRun(abortReason(signal));
  if (paths === null) return reportNotRun('no_project_folder');

  let trusted: boolean;
  try {
    trusted = await input.trust.isTrusted(paths.root);
  } catch {
    trusted = false;
  }
  if (!trusted) return reportNotRun('untrusted');

  const detection = await detectPackageManager(paths);
  if (detection.status === 'unsupported') {
    return reportNotRun(
      detection.reason,
      {
        ...(detection.packageManager === null ? {} : { packageManager: detection.packageManager }),
        ...(detection.lockfile === null ? {} : { lockfile: detection.lockfile }),
      },
      detection.detail,
    );
  }
  const { packageManager, lockfile } = detection;

  const registry = await resolveAuditRegistry({
    paths,
    pm: packageManager,
    env,
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
  });
  if (!registry.ok) {
    return reportNotRun('registry_unresolved', { packageManager, lockfile }, registry.reason);
  }
  const context: OutcomeContext = { packageManager, lockfile, registryOrigin: registry.origin };

  const refuseUnconsented = (): AuditOutcome | null => {
    if (input.consents.isConsented(paths.root, registry.origin)) return null;
    const changed = input.consents.consentedOrigins(paths.root).length > 0;
    return reportNotRun(
      changed ? 'registry_changed' : 'no_consent',
      context,
      changed
        ? `the project registry is now ${registry.origin}; consent again to audit against it`
        : `no consent to send the dependency list to ${registry.origin}`,
    );
  };
  const unconsented = refuseUnconsented();
  if (unconsented !== null) return unconsented;

  let prepared: PreparedCommand;
  try {
    const policy = new CommandPolicy({
      paths,
      trust: input.trust,
      confirm: declineAll,
      env,
      platform,
    });
    prepared = await policy.prepareAudit({ pm: packageManager, cwd: paths.root });
    assertAuditLauncher(prepared, env, detection.declared);
  } catch (error) {
    if (isPolicyViolation(error, 'workspace_untrusted')) return reportNotRun('untrusted', context);
    const message = cap(redact(error instanceof Error ? error.message : String(error)));
    log('warn', `Dependency audit failed: ${message}`);
    return failed(message, context);
  }
  // Trust and consent may have been revoked while the launcher was resolved: check both again,
  // the consent synchronously right before the spawn.
  let stillTrusted: boolean;
  try {
    stillTrusted = await input.trust.isTrusted(paths.root);
  } catch {
    stillTrusted = false;
  }
  if (isAborted(signal)) return reportNotRun(abortReason(signal), context);
  if (!stillTrusted) return reportNotRun('untrusted', context);
  const revoked = refuseUnconsented();
  if (revoked !== null) return revoked;

  // spawnAudit spawns synchronously, in this same tick.
  const outcome = await spawnAudit({
    input,
    prepared,
    platform,
    killTree: hooks.killTree ?? systemTreeKill(platform, env),
    spawnEnv: auditEnvironment(env, prepared, packageManager, registry.url),
    packageManager,
    lockfile,
    context,
  });
  if (outcome.status === 'failed') log('warn', `Dependency audit failed: ${outcome.message ?? ''}`);
  else if (outcome.status === 'not_run') {
    log('info', `Dependency audit not run (${outcome.reason})`);
  }
  return outcome;
}

interface SpawnAuditInput {
  readonly input: AuditRunInput;
  readonly prepared: PreparedCommand;
  readonly platform: NodeJS.Platform;
  readonly killTree: AuditTreeKill;
  readonly spawnEnv: Record<string, string>;
  readonly packageManager: Exclude<AuditPackageManager, 'bun'>;
  readonly lockfile: string;
  readonly context: OutcomeContext;
}

function spawnAudit(options: SpawnAuditInput): Promise<AuditOutcome> {
  const { input, prepared, platform, packageManager, lockfile, context } = options;
  const spawn: AuditSpawn = input.spawn ?? nodeSpawn;
  const redact = (text: string): string => input.redactor.redact(text);
  const timeoutMs = input.timeoutMs ?? AUDIT_TIMEOUT_MS;

  return new Promise<AuditOutcome>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(prepared.file, prepared.args, {
        cwd: prepared.cwd,
        env: options.spawnEnv,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
        detached: platform === 'linux',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve(failed(cap(redact(error instanceof Error ? error.message : String(error))), context));
      return;
    }

    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    // stderr is redacted as a stream before the bounded tail is cut, so a cut never leaves an
    // unrecognisable fragment of a secret.
    const stderrDecoder = new StringDecoder('utf8');
    const stderrRedaction = input.redactor.stream();
    let stderr = '';
    const keepStderr = (text: string): void => {
      stderr = (stderr + text).slice(-AUDIT_STDERR_KEEP_CHARS);
    };
    let settled = false;
    let killed: AuditOutcome | undefined;
    let closed = false;
    let onClosed: () => void = () => undefined;
    const closedOnce = new Promise<void>((resolveClosed) => {
      onClosed = resolveClosed;
    });

    const done = (outcome: AuditOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    // The tree kill finishes first (it needs the parent to find the children); only then is the
    // parent killed directly if still running, and the outcome reported once it closed or
    // AUDIT_KILL_SETTLE_MS passed.
    const kill = (outcome: AuditOutcome): void => {
      if (settled || killed !== undefined) return;
      killed = outcome;
      void (async () => {
        const pid = child.pid;
        if (pid !== undefined) await options.killTree(pid).catch(() => undefined);
        if (!closed) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
        }
        let settleTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          closedOnce,
          new Promise<void>((resolveSettle) => {
            settleTimer = setTimeout(resolveSettle, AUDIT_KILL_SETTLE_MS);
          }),
        ]);
        clearTimeout(settleTimer);
        done(outcome);
      })();
    };
    const onAbort = (): void => {
      kill(notRun(abortReason(input.signal), context));
    };
    const timer = setTimeout(() => {
      kill(notRun('timeout', context));
    }, timeoutMs);
    timer.unref();
    input.signal.addEventListener('abort', onAbort, { once: true });

    if (input.processTracker !== undefined && !input.processTracker.isClosed()) {
      void input.processTracker.adopt(child, AUDIT_PROCESS_NAME).catch(() => undefined);
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (killed !== undefined) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > AUDIT_MAX_STDOUT_BYTES) {
        kill(failed('audit output exceeded 20 MB', context));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      keepStderr(stderrRedaction.push(stderrDecoder.write(chunk)));
    });
    child.on('error', (error) => {
      if (killed !== undefined) return;
      done(failed(cap(redact(`could not start ${packageManager}: ${error.message}`)), context));
    });
    child.on('close', (code) => {
      closed = true;
      onClosed();
      if (killed !== undefined) return;
      keepStderr(stderrRedaction.push(stderrDecoder.end()) + stderrRedaction.end());
      let invalidIds = 0;
      const parsed = parseAuditOutput(
        packageManager,
        Buffer.concat(stdout).toString('utf8'),
        () => {
          invalidIds += 1;
        },
      );
      if (invalidIds > 0) {
        input.log(
          'warn',
          `dependency audit dropped ${String(invalidIds)} advisory ID(s) with an invalid format`,
        );
      }
      if (parsed.ok) {
        // `audit` exits non-zero when it finds advisories; a parsable report is a success.
        done({
          status: 'completed',
          ...context,
          advisories: parsed.advisories,
          candidates: advisoriesToCandidates(parsed.advisories, lockfile, packageManager),
        });
        return;
      }
      const tail = stderrTail(stderr);
      const exit = code === null ? 'was stopped' : `exited with code ${String(code)}`;
      const summary = redact(`${packageManager} audit ${exit}: ${parsed.message}`);
      done(failed(cap(tail === '' ? summary : `${summary} (${tail})`), context));
    });
  });
}
