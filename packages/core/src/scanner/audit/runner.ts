// The dependency audit (SPEC §4.4, §11.3): `<pm> audit --json` for a trusted project whose
// resolved registry origin is consented. Every refusal is an outcome, never an exception, and
// nothing is spawned before all checks pass:
//   mode allows the scanner → project folder → trusted → package manager and lockfile → registry
//   → consent for exactly that origin → `CommandPolicy.prepareAudit` → one spawn.
// The spawn pins the registry in its environment (`npm_config_registry`, and `YARN_REGISTRY` for
// Yarn classic) to the consented one, turns off update checks and corepack downloads, runs with
// `shell: false` and no window, and is killed as a tree on timeout, output overflow, cancel or
// deadline.

import { execFile, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import type { AuditNotRunReason, AuditPackageManager } from '@verdict/shared';
import { declineAll } from '../../policy/confirmation.js';
import { CommandPolicy, type PreparedCommand } from '../../policy/command-policy.js';
import { isPolicyViolation } from '../../policy/errors.js';
import { buildLaunchEnv } from '../../process/app-launcher.js';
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
const STDERR_KEEP_BYTES = 64 * 1024;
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

/** The audit's environment: the launch environment, the shim pins and the registry pin. */
export function auditEnvironment(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  prepared: Pick<PreparedCommand, 'env'>,
  pm: AuditPackageManager,
  registryUrl: string,
): Record<string, string> {
  const env = buildLaunchEnv(base, platform);
  for (const [key, value] of Object.entries(prepared.env ?? {})) setEnv(env, key, value);
  setEnv(env, 'npm_config_registry', registryUrl);
  if (pm === 'yarn') setEnv(env, 'YARN_REGISTRY', registryUrl);
  // Nothing but the consented registry: no update check, no corepack download.
  setEnv(env, 'npm_config_update_notifier', 'false');
  setEnv(env, 'NO_UPDATE_NOTIFIER', '1');
  setEnv(env, 'COREPACK_ENABLE_NETWORK', '0');
  setEnv(env, 'COREPACK_ENABLE_DOWNLOAD_PROMPT', '0');
  return env;
}

/** Kills the process tree: `taskkill /T /F` on Windows, the process group on Linux. */
function killTree(child: ChildProcess, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): void {
  const pid = child.pid;
  if (pid !== undefined) {
    if (platform === 'win32') {
      execFile(
        taskkillExe(env),
        ['/pid', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 10_000 },
        () => undefined,
      );
    } else if (platform === 'linux') {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already gone.
  }
}

/** Last lines of stderr, redacted, for the message of a failed audit. */
function stderrTail(stderr: string, redact: (text: string) => string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return redact(lines.slice(-AUDIT_STDERR_TAIL_LINES).join('\n'));
}

/** Runs the dependency audit, or reports why it did not run. Never throws for a refusal. */
export async function runDependencyAudit(input: AuditRunInput): Promise<AuditOutcome> {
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

  if (!input.consents.isConsented(paths.root, registry.origin)) {
    const changed = input.consents.consentedOrigins(paths.root).length > 0;
    return reportNotRun(
      changed ? 'registry_changed' : 'no_consent',
      context,
      changed
        ? `the project registry is now ${registry.origin}; consent again to audit against it`
        : `no consent to send the dependency list to ${registry.origin}`,
    );
  }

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
  } catch (error) {
    if (isPolicyViolation(error, 'workspace_untrusted')) return reportNotRun('untrusted', context);
    const message = cap(redact(error instanceof Error ? error.message : String(error)));
    log('warn', `Dependency audit failed: ${message}`);
    return failed(message, context);
  }
  // The signal may have fired while the launcher was resolved.
  if (isAborted(signal)) return reportNotRun(abortReason(signal), context);

  const outcome = await spawnAudit({
    input,
    prepared,
    platform,
    env,
    spawnEnv: auditEnvironment(env, platform, prepared, packageManager, registry.url),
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
  readonly env: NodeJS.ProcessEnv;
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
    let stderr = '';
    let settled = false;
    let killed: AuditOutcome | undefined;
    let settleTimer: NodeJS.Timeout | undefined;

    const done = (outcome: AuditOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(settleTimer);
      input.signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const kill = (outcome: AuditOutcome): void => {
      if (settled || killed !== undefined) return;
      killed = outcome;
      killTree(child, platform, options.env);
      settleTimer = setTimeout(() => {
        done(outcome);
      }, AUDIT_KILL_SETTLE_MS);
      settleTimer.unref();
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
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_KEEP_BYTES);
    });
    child.on('error', (error) => {
      if (killed !== undefined) {
        done(killed);
        return;
      }
      done(failed(cap(redact(`could not start ${packageManager}: ${error.message}`)), context));
    });
    child.on('close', (code) => {
      if (killed !== undefined) {
        done(killed);
        return;
      }
      const parsed = parseAuditOutput(packageManager, Buffer.concat(stdout).toString('utf8'));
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
      const tail = stderrTail(stderr, redact).split('\n').join(' | ');
      const exit = code === null ? 'was stopped' : `exited with code ${String(code)}`;
      const summary = redact(`${packageManager} audit ${exit}: ${parsed.message}`);
      done(failed(cap(tail === '' ? summary : `${summary} (${tail})`), context));
    });
  });
}
