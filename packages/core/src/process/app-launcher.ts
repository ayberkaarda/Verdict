// AppLauncher (SPEC §3.4, §4.5, §4.6): starts the services of a launch plan in parallel through
// CommandPolicy, tracks their process trees, detects and verifies their ports, health-checks them
// and reuses an already running server only when it is identified or the user confirms it.
//
// Managed launches check workspace trust before anything else, including listener discovery and
// reuse. A port is published only if every listener on it (all addresses and families) belongs to
// a process this service owns, verified by PID and start time; the health check goes to the exact
// owned endpoint (127.0.0.1 or [::1]), never to a name that may resolve to someone else.

import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { ServiceStatus } from '@verdict/shared';
import type { CommandPolicy } from '../policy/command-policy.js';
import type { ConfirmationPort } from '../policy/confirmation.js';
import { isInsideRoot, realpathNative } from '../policy/path-policy.js';
import type { LaunchPlanInput, LaunchServiceInput } from './launch-plan.js';
import { detectPorts } from './port-detection.js';
import { systemSignaller } from './process-table.js';
import {
  ProcessTracker,
  type OwnedProcess,
  type TeardownOptions,
  type TeardownReport,
} from './process-tracker.js';
import {
  LineRingBuffer,
  type OutputLine,
  type RedactLine,
  type StreamingRedactor,
} from './ring-buffer.js';
import type { ListenerInfo, ProcessInfo, ProcessSignaller, ProcessTable } from './types.js';
import { parseWindowsCommandLine } from './windows-process-table.js';

export const LAUNCH_TIMEOUT_MS = 60_000;
const HEALTH_REQUEST_TIMEOUT_MS = 5_000;
/** Samples taken of a refused child's tree before it is torn down, and the gap between them. */
const UNADOPTED_SAMPLES = 3;
const SAMPLE_GAP_MS = 150;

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
  /**
   * Streaming redactor (SPEC §11.1), e.g. `createRedactor()`; each output stream of each service
   * gets its own stream. Default: the built-in patterns.
   */
  readonly redactor?: StreamingRedactor;
  /** Extra per-line redaction, applied after the streaming redactor. */
  readonly redact?: RedactLine;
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
  /** Stops a child whose adoption failed. Default: the system signaller. */
  readonly signaller?: ProcessSignaller;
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
  const nodeOptions = takeEnv(env, 'NODE_OPTIONS', platform)?.trim() ?? '';
  takeEnv(env, 'BROWSER', platform);
  takeEnv(env, 'FORCE_COLOR', platform);
  env['BROWSER'] = 'none';
  env['FORCE_COLOR'] = '0';
  env['NODE_OPTIONS'] = /(?:^|\s)--enable-source-maps(?:\s|$)/.test(nodeOptions)
    ? nodeOptions
    : `${nodeOptions} --enable-source-maps`.trim();
  return env;
}

/** Removes every spelling of `name` (case-insensitive on Windows) and returns the first value. */
function takeEnv(
  env: Record<string, string>,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  let found: string | undefined;
  for (const key of Object.keys(env)) {
    if (key === name || (platform === 'win32' && key.toUpperCase() === name.toUpperCase())) {
      found ??= env[key];
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- env keys are dynamic
      delete env[key];
    }
  }
  return found;
}

/**
 * True if a command line refers to a path inside `root` as a whole argument (SPEC §3.4 heuristic).
 * Kept for display and diagnostics; reuse decisions use {@link argumentsPointInside}.
 */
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
    const before = index === 0 ? undefined : haystack[index - 1];
    const after = haystack[index + needle.length];
    const starts = before === undefined || /["'\s]/.test(before);
    if (starts && (after === undefined || /[\\/"'\s]/.test(after))) return true;
    index = haystack.indexOf(needle, index + 1);
  }
  return false;
}

/** Node options whose value is the next argument (so it is not the script). */
const OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--env-file',
  '--title',
  '--input-type',
  '--inspect-port',
  '--stack-size',
  '--max-old-space-size',
]);

/** Options after which no script file runs. */
const INLINE_CODE: ReadonlySet<string> = new Set(['-e', '--eval', '-p', '--print', '-i', '--interactive', '-']);

/**
 * Lexically inside `root`, then canonically inside it. Only plain absolute local paths are
 * considered: relative, UNC and device paths are never resolved.
 */
async function argumentPathInside(
  root: string,
  candidate: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (candidate.length === 0 || candidate.includes('\0')) return false;
  let lexical: string;
  let lexicalRoot: string;
  if (platform === 'win32') {
    const normal = candidate.replaceAll('/', '\\');
    if (!/^[A-Za-z]:\\/.test(normal)) return false;
    lexical = path.win32.resolve(normal).toLowerCase();
    lexicalRoot = root.toLowerCase();
  } else {
    if (!candidate.startsWith('/')) return false;
    lexical = path.posix.resolve(candidate);
    lexicalRoot = root;
  }
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = lexicalRoot.endsWith(sep) ? lexicalRoot : lexicalRoot + sep;
  if (lexical !== lexicalRoot && !lexical.startsWith(prefix)) return false;
  try {
    return isInsideRoot(root, await realpathNative(candidate));
  } catch {
    return false;
  }
}

/**
 * True if a process's arguments show it runs from `root`: its executable, or the script it runs
 * (the first argument that is not an option), canonically lies inside the canonical `root`. The
 * workspace path appearing in any other argument is not evidence.
 */
export async function argumentsPointInside(
  root: string,
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const [executable, ...rest] = argv;
  if (executable !== undefined && (await argumentPathInside(root, executable, platform))) return true;
  let script: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? '';
    if (arg === '--') {
      script = rest[index + 1];
      break;
    }
    if (INLINE_CODE.has(arg)) return false;
    if (arg.startsWith('-')) {
      if (OPTIONS_WITH_VALUE.has(arg)) index += 1;
      continue;
    }
    script = arg;
    break;
  }
  return script !== undefined && argumentPathInside(root, script, platform);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function handleAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

class LaunchFailure extends Error {
  override readonly name = 'LaunchFailure';
}

type ExistingListener =
  | { readonly kind: 'free' }
  | { readonly kind: 'reuse'; readonly reuse: ReuseKind; readonly pid: number | undefined }
  | { readonly kind: 'refused'; readonly pid: number | undefined }
  | { readonly kind: 'changed'; readonly pid: number | undefined };

/** A listener with its owner's identity as read right after the listener query. */
interface ListenerOwner {
  readonly listener: ListenerInfo;
  /** Undefined if the owner is unknown, exited or its identity is unreadable. */
  readonly info: ProcessInfo | undefined;
}

/** Ownership of every listener on one port. */
type Endpoint =
  | { readonly kind: 'owned'; readonly url: string; readonly fingerprint: string }
  | { readonly kind: 'foreign'; readonly detail: string }
  | { readonly kind: 'unsettled'; readonly problem: string };

function fingerprint(owners: readonly ListenerOwner[]): string {
  return owners
    .map(({ listener, info }) =>
      [listener.address ?? '?', String(listener.pid), info?.startTime ?? '?'].join('|'),
    )
    .sort()
    .join(',');
}

/** The URL host that reaches exactly this listener. */
function endpointHost(listeners: readonly ListenerInfo[]): string {
  const v4 = listeners.find((listener) => (listener.family ?? 4) === 4);
  if (v4 !== undefined) {
    return v4.address === undefined || v4.address === '0.0.0.0' ? '127.0.0.1' : v4.address;
  }
  const address = listeners[0]?.address;
  return address === undefined || address === '::' ? '[::1]' : `[${address}]`;
}

export class AppLauncher {
  readonly tracker: ProcessTracker;
  private readonly options: AppLauncherOptions;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly signaller: ProcessSignaller;
  /** Closed by teardown: nothing is spawned afterwards. */
  private closed = false;

  constructor(options: AppLauncherOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? LAUNCH_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.signaller = options.signaller ?? systemSignaller;
    this.tracker =
      options.tracker ?? new ProcessTracker({ table: options.table, platform: this.platform });
  }

  /** Starts every service in parallel. A failed service does not stop the others. */
  async launch(plan: LaunchPlanInput, signal?: AbortSignal): Promise<LaunchResult> {
    if (!this.closed) this.tracker.start();
    // Trust is checked once, before any listener is discovered or reused (SPEC §4.8).
    const trust = this.options.commandPolicy.assertTrusted().then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    const services = await Promise.all(
      plan.services.map((service) => this.launchOne(service, trust, signal)),
    );
    return { services };
  }

  /**
   * Stops every process this launcher started; reused services are never touched. With
   * `timeoutMs`, returns by then and reports what it could not verify.
   */
  teardown(options: TeardownOptions = {}): Promise<TeardownReport> {
    this.closed = true;
    return this.tracker.teardown(options);
  }

  private emit(event: ServiceStatusEvent): void {
    this.options.onStatus?.(event);
  }

  private outputBuffer(): LineRingBuffer {
    const { redactor, redact } = this.options;
    if (redactor === undefined) return new LineRingBuffer(redact ?? ((line) => line));
    return new LineRingBuffer(redactor, undefined, redact);
  }

  private assertOpen(): void {
    if (this.closed || this.tracker.isClosed()) {
      throw new LaunchFailure('the launcher was torn down before the service started');
    }
  }

  private async launchOne(
    service: LaunchServiceInput,
    trust: Promise<Error | undefined>,
    signal: AbortSignal | undefined,
  ): Promise<ServiceLaunchResult> {
    const output = this.outputBuffer();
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
      const untrusted = await trust;
      if (untrusted !== undefined) throw untrusted;
      this.assertOpen();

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
        if (existing.kind === 'changed') {
          throw new LaunchFailure(
            `the listener on port ${String(service.expectedPort)} changed while its reuse was ` +
              'being confirmed; it was not reused',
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
      // Teardown may have started while the command was prepared or confirmed.
      this.assertOpen();

      const env = buildLaunchEnv(this.options.env ?? process.env, this.platform);
      for (const [key, value] of Object.entries(prepared.env ?? {})) {
        takeEnv(env, key, this.platform);
        env[key] = value;
      }
      const child = spawn(prepared.file, [...prepared.args], {
        cwd: prepared.cwd,
        env,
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

      let owned: OwnedProcess | undefined;
      try {
        owned = await this.tracker.adopt(child, service.name);
      } catch (error) {
        await this.stopUnadopted(child, service.name);
        throw new LaunchFailure(`the started process could not be tracked: ${errorMessage(error)}`);
      }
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

  /**
   * Stops a child that the run's tracker refused. A bare tree kill right after spawn races with the
   * child's own startup, and a descendant created meanwhile would escape; so the child goes to a
   * tracker of its own, which admits the descendants it has started (by live parent, PID and start
   * time) and then tears the whole tree down with the usual verified signals.
   */
  private async stopUnadopted(child: ChildProcess, service: string): Promise<void> {
    if (child.pid === undefined || !handleAlive(child)) return;
    const own = new ProcessTracker({
      table: this.options.table,
      platform: this.platform,
      signaller: this.signaller,
    });
    try {
      await own.adopt(child, service);
      for (let round = 0; round < UNADOPTED_SAMPLES; round += 1) {
        await own.sample();
        await new Promise((resolve) => setTimeout(resolve, SAMPLE_GAP_MS));
      }
    } catch {
      // Tear down whatever was recorded.
    }
    await own.teardown().catch(() => undefined);
    if (handleAlive(child)) child.kill('SIGKILL');
  }

  /** Every listener on `port` with its owner's identity. */
  private async listenerOwners(port: number): Promise<ListenerOwner[]> {
    const listeners = (await this.options.table.listeners()).filter((entry) => entry.port === port);
    return Promise.all(
      listeners.map(async (listener) => ({
        listener,
        info:
          listener.pid === undefined
            ? undefined
            : await this.options.table.get(listener.pid).catch(() => undefined),
      })),
    );
  }

  private async commandArgs(pid: number): Promise<string[] | undefined> {
    const table = this.options.table;
    if (table.commandArgs !== undefined) return table.commandArgs(pid).catch(() => undefined);
    if (this.platform !== 'win32') return undefined;
    const line = await table.commandLine(pid).catch(() => undefined);
    return line === undefined ? undefined : parseWindowsCommandLine(line);
  }

  /** True if `owner` was started by Verdict earlier or runs from the workspace. */
  private async identified(owner: ListenerOwner): Promise<boolean> {
    const { info } = owner;
    if (info === undefined) return false;
    const recorded = this.options.recorded;
    if (recorded !== undefined && (await recorded.isRecorded(info.pid, info.startTime))) return true;
    const args = await this.commandArgs(info.pid);
    if (args === undefined) return false;
    const inside = await argumentsPointInside(
      this.options.commandPolicy.paths.root,
      args,
      this.platform,
    );
    if (!inside) return false;
    // The arguments must belong to the process whose identity was read.
    const again = await this.options.table.get(info.pid).catch(() => undefined);
    return again?.startTime === info.startTime;
  }

  /** SPEC §3.4: a listener on the expected port is reused only if identified or confirmed. */
  private async existingListener(service: LaunchServiceInput, port: number): Promise<ExistingListener> {
    const owners = await this.listenerOwners(port);
    if (owners.length === 0) return { kind: 'free' };
    const pid = owners.find((owner) => owner.listener.pid !== undefined)?.listener.pid;
    const evidence = await Promise.all(owners.map((owner) => this.identified(owner)));
    if (evidence.every(Boolean)) return { kind: 'reuse', reuse: 'identified', pid };

    const confirmed = await this.options.confirm.confirm({
      kind: 'reuse-listener',
      service: service.name,
      port,
      pid,
    });
    if (!confirmed) return { kind: 'refused', pid };
    // The confirmation covered the listeners shown; anything that changed meanwhile is refused.
    const again = await this.listenerOwners(port);
    const readable = again.every((owner) => owner.listener.pid === undefined || owner.info !== undefined);
    if (!readable || fingerprint(again) !== fingerprint(owners)) return { kind: 'changed', pid };
    return { kind: 'reuse', reuse: 'confirmed', pid };
  }

  /**
   * Checks that every listener on `port` belongs to `service`, by PID and start time. A listener
   * owned by anyone else makes the port ambiguous; it is never published.
   */
  private async endpoint(service: string, port: number, resampled = false): Promise<Endpoint> {
    const owners = await this.listenerOwners(port);
    if (owners.length === 0) return { kind: 'unsettled', problem: `port ${String(port)} is not listening` };
    for (const { listener, info } of owners) {
      if (listener.pid === undefined) {
        return { kind: 'foreign', detail: 'a process whose owner cannot be read' };
      }
      if (info === undefined) {
        return { kind: 'unsettled', problem: `the owner of port ${String(port)} cannot be verified` };
      }
      const owner = this.tracker.ownerOf(info.pid, info.startTime);
      if (owner?.service === service) continue;
      if (owner === undefined && !resampled) {
        // A descendant may have started since the last sample.
        await this.tracker.sample().catch(() => undefined);
        return this.endpoint(service, port, true);
      }
      return {
        kind: 'foreign',
        detail: `PID ${String(info.pid)}${listener.address === undefined ? '' : ` on ${listener.address}`}`,
      };
    }
    return {
      kind: 'owned',
      url: `http://${endpointHost(owners.map((owner) => owner.listener))}:${String(port)}`,
      fingerprint: fingerprint(owners),
    };
  }

  private foreignFailure(port: number, detail: string): LaunchFailure {
    return new LaunchFailure(
      `port ${String(port)} is also served by a process not started by Verdict (${detail}); ` +
        'its origin is not published',
    );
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
        const endpoint = await this.endpoint(service.name, port).catch(
          (error: unknown): Endpoint => ({ kind: 'unsettled', problem: errorMessage(error) }),
        );
        if (endpoint.kind === 'foreign') throw this.foreignFailure(port, endpoint.detail);
        if (endpoint.kind === 'unsettled') {
          lastProblem = endpoint.problem;
        } else {
          lastProblem = await this.probe(endpoint.url, port, healthPath, deadline, signal);
          if (lastProblem === '') {
            // The listeners must be the same ones after the request.
            const after = await this.endpoint(service.name, port).catch(
              (error: unknown): Endpoint => ({ kind: 'unsettled', problem: errorMessage(error) }),
            );
            if (after.kind === 'foreign') throw this.foreignFailure(port, after.detail);
            if (after.kind === 'owned' && after.fingerprint === endpoint.fingerprint) return port;
            lastProblem = `the listeners on port ${String(port)} changed during the health check`;
          }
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

  /** One health request; resolves '' when healthy, otherwise the problem. */
  private async probe(
    url: string,
    port: number,
    healthPath: string,
    deadline: number,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const remaining = Math.max(1, deadline - Date.now());
    const timeout = AbortSignal.timeout(Math.min(HEALTH_REQUEST_TIMEOUT_MS, remaining));
    const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      const { status } = await this.options.healthCheck(`${url}${healthPath}`, requestSignal);
      return status < 500 ? '' : `health check on port ${String(port)} returned ${String(status)}`;
    } catch (error) {
      return `health check on port ${String(port)} failed: ${errorMessage(error)}`;
    }
  }
}
