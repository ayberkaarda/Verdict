// AppLauncher (SPEC §3.4, §4.5, §4.6): starts the services of a launch plan in parallel through
// CommandPolicy, tracks their process trees, detects and verifies their ports, health-checks them
// and reuses an already running server only when it is identified or the user confirms it.

import { spawn } from 'node:child_process';
import type { ServiceStatus } from '@verdict/shared';
import type { CommandPolicy } from '../policy/command-policy.js';
import type { ConfirmationPort } from '../policy/confirmation.js';
import type { LaunchPlanInput, LaunchServiceInput } from './launch-plan.js';
import { detectPorts } from './port-detection.js';
import { ProcessTracker, type OwnedProcess, type TeardownReport } from './process-tracker.js';
import { LineRingBuffer, type OutputLine, type RedactLine } from './ring-buffer.js';
import type { ProcessTable } from './types.js';

export const LAUNCH_TIMEOUT_MS = 60_000;
const HEALTH_REQUEST_TIMEOUT_MS = 5_000;

/** GET `url`; resolves with the status. Wired to SafeHttpClient (SPEC §4.4) by the caller. */
export type HealthCheck = (url: string, signal: AbortSignal) => Promise<{ readonly status: number }>;

/** Processes Verdict started for this project in earlier runs (SPEC §3.4). */
export interface RecordedProcessRegistry {
  isRecorded(pid: number, startTime: string): boolean | Promise<boolean>;
}

export type ReuseKind = 'identified' | 'confirmed';

export interface ServiceStatusEvent {
  readonly service: string;
  readonly status: ServiceStatus;
  readonly port?: number;
  readonly origin?: string;
  readonly reuse?: ReuseKind;
  readonly detail?: string;
}

export interface ServiceLaunchResult {
  readonly name: string;
  readonly status: 'up' | 'reused' | 'failed';
  readonly port: number | undefined;
  /** `http://localhost:<port>`; the run's OriginSet is built from these (SPEC §4.4). */
  readonly origin: string | undefined;
  readonly reuse: ReuseKind | undefined;
  readonly pid: number | undefined;
  /** Command as shown in the launch plan. */
  readonly command: string | undefined;
  readonly error: string | undefined;
  /** Last 200 redacted lines of output; its stderr tail is the evidence for a failed service. */
  readonly output: LineRingBuffer;
}

export interface LaunchResult {
  readonly services: readonly ServiceLaunchResult[];
}

export interface AppLauncherOptions {
  readonly commandPolicy: CommandPolicy;
  readonly table: ProcessTable;
  /** Defaults to a tracker over `table`. */
  readonly tracker?: ProcessTracker;
  /** Redactor applied to every output line before it is buffered or emitted (SPEC §11.1). */
  readonly redact: RedactLine;
  readonly healthCheck: HealthCheck;
  readonly confirm: ConfirmationPort;
  readonly recorded?: RecordedProcessRegistry;
  readonly onStatus?: (event: ServiceStatusEvent) => void;
  readonly onOutput?: (service: string, line: OutputLine) => void;
  /** Lets the caller persist started PIDs for later identification. */
  readonly onSpawned?: (service: string, process: OwnedProcess) => void;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  /** Base environment for launched services. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

/** Launch environment (SPEC §4.5): no browser, no colour, source maps on. */
export function buildLaunchEnv(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  const take = (name: string): string | undefined => {
    let found: string | undefined;
    for (const key of Object.keys(env)) {
      if (key === name || (platform === 'win32' && key.toUpperCase() === name)) {
        found ??= env[key];
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- env keys are dynamic
        delete env[key];
      }
    }
    return found;
  };
  take('BROWSER');
  take('FORCE_COLOR');
  const nodeOptions = take('NODE_OPTIONS')?.trim() ?? '';
  env['BROWSER'] = 'none';
  env['FORCE_COLOR'] = '0';
  env['NODE_OPTIONS'] = /(?:^|\s)--enable-source-maps(?:\s|$)/.test(nodeOptions)
    ? nodeOptions
    : `${nodeOptions} --enable-source-maps`.trim();
  return env;
}

/** True if a command line refers to a path inside `root` (SPEC §3.4 heuristic). */
export function commandLineInside(
  root: string,
  commandLine: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const windows = platform === 'win32';
  const haystack = windows ? commandLine.replaceAll('/', '\\').toLowerCase() : commandLine;
  const needle = windows ? root.toLowerCase() : root;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    const next = haystack[index + needle.length];
    if (next === undefined || /[\\/"'\s]/.test(next)) return true;
    index = haystack.indexOf(needle, index + 1);
  }
  return false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class LaunchFailure extends Error {
  override readonly name = 'LaunchFailure';
}

type ExistingListener =
  | { readonly kind: 'free' }
  | { readonly kind: 'reuse'; readonly reuse: ReuseKind; readonly pid: number | undefined }
  | { readonly kind: 'refused'; readonly pid: number | undefined };

export class AppLauncher {
  readonly tracker: ProcessTracker;
  private readonly options: AppLauncherOptions;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(options: AppLauncherOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? LAUNCH_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.tracker =
      options.tracker ?? new ProcessTracker({ table: options.table, platform: this.platform });
  }

  /** Starts every service in parallel. A failed service does not stop the others. */
  async launch(plan: LaunchPlanInput, signal?: AbortSignal): Promise<LaunchResult> {
    this.tracker.start();
    const services = await Promise.all(plan.services.map((service) => this.launchOne(service, signal)));
    return { services };
  }

  /** Stops every process this launcher started; reused services are never touched. */
  teardown(): Promise<TeardownReport> {
    return this.tracker.teardown();
  }

  private emit(event: ServiceStatusEvent): void {
    this.options.onStatus?.(event);
  }

  private async launchOne(
    service: LaunchServiceInput,
    signal: AbortSignal | undefined,
  ): Promise<ServiceLaunchResult> {
    const output = new LineRingBuffer(this.options.redact);
    const onOutput = this.options.onOutput;
    if (onOutput !== undefined) {
      output.onLine((line) => {
        onOutput(service.name, line);
      });
    }
    const base = {
      name: service.name,
      port: undefined,
      origin: undefined,
      reuse: undefined,
      pid: undefined,
      command: undefined,
      error: undefined,
      output,
    };

    this.emit({ service: service.name, status: 'starting' });
    let command: string | undefined;
    let pid: number | undefined;
    try {
      if (service.expectedPort !== undefined) {
        const existing = await this.existingListener(service, service.expectedPort);
        if (existing.kind === 'reuse') {
          const port = service.expectedPort;
          const origin = `http://localhost:${String(port)}`;
          this.emit({ service: service.name, status: 'reused', port, origin, reuse: existing.reuse });
          return { ...base, status: 'reused', port, origin, reuse: existing.reuse, pid: existing.pid };
        }
        if (existing.kind === 'refused') {
          throw new LaunchFailure(
            `port ${String(service.expectedPort)} is in use by a process Verdict cannot identify, ` +
              'and its reuse was not confirmed',
          );
        }
      }

      const prepared = await this.options.commandPolicy.prepare({
        pm: service.command.pm,
        verb: service.command.verb,
        ...(service.command.script === undefined ? {} : { script: service.command.script }),
        cwd: service.cwd,
      });
      command = prepared.display;
      signal?.throwIfAborted();

      const child = spawn(prepared.file, [...prepared.args], {
        cwd: prepared.cwd,
        env: buildLaunchEnv(this.options.env ?? process.env, this.platform),
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: prepared.windowsVerbatimArguments,
        // Linux: own process group, so teardown can signal the whole group (SPEC §4.5).
        detached: this.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      pid = child.pid;
      const exited = new Promise<string>((resolve) => {
        child.once('error', (error) => {
          resolve(`could not start: ${error.message}`);
        });
        child.once('exit', (code, exitSignal) => {
          resolve(
            exitSignal === null
              ? `exited with code ${String(code)} before it was ready`
              : `was stopped by ${exitSignal} before it was ready`,
          );
        });
      });
      // Ports are detected on complete lines (after redaction), on both streams.
      const candidates: number[] = [];
      output.onLine(({ line }) => {
        for (const port of detectPorts(line)) if (!candidates.includes(port)) candidates.push(port);
      });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        output.write('stdout', chunk);
      });
      child.stderr.on('data', (chunk: string) => {
        output.write('stderr', chunk);
      });
      child.once('close', () => {
        output.flush();
      });

      const owned = await this.tracker.adopt(child, service.name);
      if (owned !== undefined) this.options.onSpawned?.(service.name, owned);

      const port = await this.waitUntilReady(service, candidates, exited, signal);
      const origin = `http://localhost:${String(port)}`;
      this.emit({ service: service.name, status: 'up', port, origin });
      return { ...base, status: 'up', port, origin, pid, command };
    } catch (error) {
      const message = signal?.aborted === true ? 'cancelled' : errorMessage(error);
      this.emit({ service: service.name, status: 'failed', detail: message });
      return { ...base, status: 'failed', pid, command, error: message };
    }
  }

  /** SPEC §3.4: a listener on the expected port is reused only if identified or confirmed. */
  private async existingListener(service: LaunchServiceInput, port: number): Promise<ExistingListener> {
    const listeners = (await this.options.table.listeners()).filter((entry) => entry.port === port);
    if (listeners.length === 0) return { kind: 'free' };
    const root = this.options.commandPolicy.paths.root;
    for (const listener of listeners) {
      if (listener.pid === undefined) continue;
      const info = await this.options.table.get(listener.pid).catch(() => undefined);
      if (info !== undefined && this.options.recorded !== undefined) {
        if (await this.options.recorded.isRecorded(info.pid, info.startTime)) {
          return { kind: 'reuse', reuse: 'identified', pid: listener.pid };
        }
      }
      const commandLine = await this.options.table.commandLine(listener.pid).catch(() => undefined);
      if (commandLine !== undefined && commandLineInside(root, commandLine, this.platform)) {
        return { kind: 'reuse', reuse: 'identified', pid: listener.pid };
      }
    }
    const pid = listeners.find((entry) => entry.pid !== undefined)?.pid;
    const confirmed = await this.options.confirm.confirm({
      kind: 'reuse-listener',
      service: service.name,
      port,
      pid,
    });
    return confirmed ? { kind: 'reuse', reuse: 'confirmed', pid } : { kind: 'refused', pid };
  }

  /** Waits until an owned PID listens on a detected (or expected) port and the health check passes. */
  private async waitUntilReady(
    service: LaunchServiceInput,
    candidates: readonly number[],
    exited: Promise<string>,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    const deadline = Date.now() + this.timeoutMs;
    let exitReason: string | undefined;
    void exited.then((reason) => {
      exitReason = reason;
    });
    const healthPath = service.healthPath ?? '/';
    let lastProblem = 'no listening port was detected';

    for (;;) {
      signal?.throwIfAborted();
      if (exitReason !== undefined) throw new LaunchFailure(exitReason);
      if (Date.now() >= deadline) {
        throw new LaunchFailure(
          `did not become ready within ${String(Math.round(this.timeoutMs / 1000))} s (${lastProblem})`,
        );
      }

      await this.tracker.sample().catch(() => undefined);
      const owned = await this.tracker.ownedListeners(service.name).catch(() => []);
      const ownedPorts = new Set(owned.map((entry) => entry.port));
      const wanted =
        service.expectedPort === undefined ? candidates : [...candidates, service.expectedPort];
      const port =
        wanted.find((candidate) => ownedPorts.has(candidate)) ??
        (wanted.length === 0 ? [...ownedPorts].sort((a, b) => a - b)[0] : undefined);

      if (port === undefined) {
        lastProblem =
          wanted.length === 0
            ? 'no listening port was detected'
            : `port ${wanted.map(String).join(', ')} is not served by a process Verdict started`;
      } else {
        const remaining = Math.max(1, deadline - Date.now());
        const timeout = AbortSignal.timeout(Math.min(HEALTH_REQUEST_TIMEOUT_MS, remaining));
        const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
        try {
          const { status } = await this.options.healthCheck(
            `http://localhost:${String(port)}${healthPath}`,
            requestSignal,
          );
          if (status < 500) return port;
          lastProblem = `health check on port ${String(port)} returned ${String(status)}`;
        } catch (error) {
          lastProblem = `health check on port ${String(port)} failed: ${errorMessage(error)}`;
        }
      }

      // Wait for the next poll, but wake up at once on exit or cancel.
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, this.pollIntervalMs);
        signal?.addEventListener('abort', done, { once: true });
        void exited.then(done);
      });
    }
  }
}
