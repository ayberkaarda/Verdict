// ProcessTracker (SPEC §4.5, ADR-0004): owns every process Verdict started and every descendant it
// observed while the run was active, and tears them down without ever signalling a reused PID.
//
// - Ownership starts at creation: a spawned PID is recorded with its start time.
// - Every 500 ms the descendant tree is sampled; new descendants (PID + start time) become owned
//   and stay owned after their parent exits.
// - Teardown: Windows `taskkill /T /F` per live root, then a kill for every owned PID still alive;
//   Linux SIGTERM to owned process groups, SIGKILL after a grace period. Direct children are
//   signalled through their ChildProcess handle; any other PID or group only if its start time,
//   re-read immediately before the signal, matches the recorded one.
// - Verification: each owned PID must be gone (or carry another start time) and each owned port
//   must be free. Survivors are reported, never ignored.

import type { ChildProcess } from 'node:child_process';
import { systemSignaller } from './process-table.js';
import {
  compareStartTimes,
  type ListenerInfo,
  type ProcessInfo,
  type ProcessSignaller,
  type ProcessTable,
} from './types.js';

export const SAMPLE_INTERVAL_MS = 500;
export const TERM_GRACE_MS = 1500;

export interface OwnedProcess {
  readonly pid: number;
  /** Undefined only if a direct child exited before its start time could be read. */
  readonly startTime: string | undefined;
  readonly pgid: number | undefined;
  /** The service (or other label) whose root this process descends from. */
  readonly service: string;
  /** True for a process Verdict spawned itself. */
  readonly root: boolean;
}

export interface OwnedListener extends ListenerInfo {
  readonly pid: number;
  readonly service: string;
}

export interface Survivor {
  readonly pid: number;
  readonly startTime: string | undefined;
  readonly service: string;
  readonly commandLine: string | undefined;
}

export interface TeardownReport {
  /** PIDs (or, on Linux, process-group IDs as negative numbers) that were signalled. */
  readonly signalled: readonly number[];
  /** Owned processes still alive with their recorded start time after teardown. */
  readonly survivors: readonly Survivor[];
  /** Owned PIDs whose identity could not be established; never signalled, possibly alive. */
  readonly unverifiable: readonly Survivor[];
  /** Owned ports still listening after teardown. */
  readonly busyPorts: readonly number[];
  readonly durationMs: number;
}

export interface ProcessTrackerOptions {
  readonly table: ProcessTable;
  readonly platform?: NodeJS.Platform;
  readonly intervalMs?: number;
  readonly signaller?: ProcessSignaller;
  /** Linux: time between SIGTERM and SIGKILL. */
  readonly termGraceMs?: number;
  /** How long verification waits for processes to disappear and ports to close. */
  readonly verifyTimeoutMs?: number;
  /** Errors from background sampling (the tracker keeps running). */
  readonly onError?: (error: unknown) => void;
}

interface OwnedRecord {
  pid: number;
  startTime: string | undefined;
  pgid: number | undefined;
  service: string;
  root: boolean;
  child: ChildProcess | undefined;
  /** Seen missing (or with another start time) in a later sample. */
  gone: boolean;
}

function handleAlive(child: ChildProcess | undefined): child is ChildProcess {
  return child?.exitCode === null && child.signalCode === null;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class ProcessTracker {
  private readonly table: ProcessTable;
  private readonly platform: NodeJS.Platform;
  private readonly intervalMs: number;
  private readonly signaller: ProcessSignaller;
  private readonly termGraceMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly onError: (error: unknown) => void;

  private readonly records: OwnedRecord[] = [];
  private readonly keys = new Set<string>();
  private readonly ports = new Map<number, string>();
  private timer: NodeJS.Timeout | undefined;
  private sampling: Promise<void> | undefined;
  private closed = false;

  constructor(options: ProcessTrackerOptions) {
    this.table = options.table;
    this.platform = options.platform ?? process.platform;
    this.intervalMs = options.intervalMs ?? SAMPLE_INTERVAL_MS;
    this.signaller = options.signaller ?? systemSignaller;
    this.termGraceMs = options.termGraceMs ?? TERM_GRACE_MS;
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 2000;
    this.onError = options.onError ?? (() => undefined);
  }

  /** Records a process Verdict just spawned. Resolves once its start time has been read. */
  async adopt(child: ChildProcess, service: string): Promise<OwnedProcess | undefined> {
    if (this.closed) throw new Error('process tracker is already torn down');
    const pid = child.pid;
    if (pid === undefined) return undefined;
    const record: OwnedRecord = {
      pid,
      startTime: undefined,
      pgid: undefined,
      service,
      root: true,
      child,
      gone: false,
    };
    this.records.push(record);
    try {
      const info = await this.table.get(pid);
      if (info !== undefined && handleAlive(child)) this.fill(record, info);
    } catch (error) {
      this.onError(error);
    }
    return this.view(record);
  }

  /**
   * Records a process known by PID and start time (for example one restored from the database).
   * It is signalled only after its start time has been re-checked.
   */
  adoptRecorded(process: { pid: number; startTime: string; pgid?: number }, service: string): void {
    if (this.closed) throw new Error('process tracker is already torn down');
    const key = `${String(process.pid)}@${process.startTime}`;
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.records.push({
      pid: process.pid,
      startTime: process.startTime,
      pgid: process.pgid,
      service,
      root: false,
      child: undefined,
      gone: false,
    });
  }

  /** Starts sampling the descendant tree every {@link SAMPLE_INTERVAL_MS}. */
  start(): void {
    if (this.timer !== undefined || this.closed) return;
    this.timer = setInterval(() => {
      this.sample().catch(this.onError);
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Every process owned so far, including those that already exited. */
  owned(): OwnedProcess[] {
    return this.records.map((record) => this.view(record));
  }

  /** True if `pid` with `startTime` is (or was) owned. */
  isOwned(pid: number, startTime: string): boolean {
    return this.keys.has(`${String(pid)}@${startTime}`);
  }

  /** Ports recorded as owned so far. */
  ownedPorts(): number[] {
    return [...this.ports.keys()];
  }

  /** Takes one sample now; concurrent callers share it. */
  sample(): Promise<void> {
    this.sampling ??= this.takeSample().finally(() => {
      this.sampling = undefined;
    });
    return this.sampling;
  }

  /** Listeners whose owning PID is owned (optionally for one service); records them as owned ports. */
  async ownedListeners(service?: string): Promise<OwnedListener[]> {
    const candidates = this.records.filter(
      (record) => !record.gone && (service === undefined || record.service === service),
    );
    if (candidates.length === 0) return [];
    const byPid = new Map(candidates.map((record) => [record.pid, record]));
    const listeners = await this.table.listeners(new Set(byPid.keys()));
    const result: OwnedListener[] = [];
    for (const listener of listeners) {
      const owner = listener.pid === undefined ? undefined : byPid.get(listener.pid);
      if (owner === undefined || listener.pid === undefined) continue;
      this.ports.set(listener.port, owner.service);
      result.push({ port: listener.port, pid: listener.pid, service: owner.service });
    }
    return result;
  }

  /** Stops sampling, kills every owned process and verifies that they and their ports are gone. */
  async teardown(): Promise<TeardownReport> {
    const started = Date.now();
    this.stop();
    this.closed = true;
    try {
      await this.sample();
    } catch (error) {
      this.onError(error);
    }
    try {
      await this.ownedListeners();
    } catch (error) {
      this.onError(error);
    }
    const signalled: number[] = [];
    const unverifiable = new Map<OwnedRecord, Survivor>();
    if (this.platform === 'win32') await this.killWindows(signalled, unverifiable);
    else await this.killPosix(signalled, unverifiable);
    const { survivors, busyPorts } = await this.verify(unverifiable);
    return {
      signalled,
      survivors,
      unverifiable: [...unverifiable.values()],
      busyPorts,
      durationMs: Date.now() - started,
    };
  }

  private view(record: OwnedRecord): OwnedProcess {
    return {
      pid: record.pid,
      startTime: record.startTime,
      pgid: record.pgid,
      service: record.service,
      root: record.root,
    };
  }

  private fill(record: OwnedRecord, info: ProcessInfo): void {
    record.startTime = info.startTime;
    record.pgid = info.pgid;
    this.keys.add(`${String(info.pid)}@${info.startTime}`);
  }

  private async takeSample(): Promise<void> {
    const snapshot = await this.table.snapshot();
    const alive = new Map(snapshot.map((info) => [info.pid, info]));

    for (const record of this.records) {
      const current = alive.get(record.pid);
      if (record.startTime === undefined) {
        if (current !== undefined && handleAlive(record.child)) this.fill(record, current);
        else if (!handleAlive(record.child)) record.gone = true;
        continue;
      }
      record.gone = current?.startTime !== record.startTime;
    }

    // Walk to a fixed point so grandchildren that appeared in the same sample are found too.
    let added = true;
    while (added) {
      added = false;
      for (const info of snapshot) {
        if (info.pid === process.pid || this.keys.has(`${String(info.pid)}@${info.startTime}`)) {
          continue;
        }
        const parent = this.parentOf(info, alive);
        if (parent === undefined) continue;
        this.keys.add(`${String(info.pid)}@${info.startTime}`);
        this.records.push({
          pid: info.pid,
          startTime: info.startTime,
          pgid: info.pgid,
          service: parent.service,
          root: false,
          child: undefined,
          gone: false,
        });
        added = true;
      }
    }
  }

  /** The owned record that is `info`'s parent, checked by start time so a reused PID never matches. */
  private parentOf(info: ProcessInfo, alive: ReadonlyMap<number, ProcessInfo>): OwnedRecord | undefined {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const record = this.records[i];
      if (record?.pid !== info.ppid) continue;
      if (record.startTime === undefined) {
        if (handleAlive(record.child)) return record;
        continue;
      }
      const current = alive.get(record.pid);
      // The parent PID now belongs to another process that is not ours.
      if (current !== undefined && current.startTime !== record.startTime) continue;
      if (compareStartTimes(info.startTime, record.startTime) >= 0) return record;
    }
    return undefined;
  }

  private async freshSnapshot(): Promise<Map<number, ProcessInfo> | undefined> {
    try {
      const snapshot = await this.table.snapshot();
      return new Map(snapshot.map((info) => [info.pid, info]));
    } catch (error) {
      this.onError(error);
      return undefined;
    }
  }

  /**
   * Signals `record` only if its identity is confirmed: through its handle for a live direct
   * child, otherwise only if the start time just read matches the recorded one.
   */
  private signalVerified(
    record: OwnedRecord,
    signal: NodeJS.Signals,
    current: ReadonlyMap<number, ProcessInfo> | undefined,
    signalled: number[],
    unverifiable: Map<OwnedRecord, Survivor>,
  ): void {
    if (handleAlive(record.child)) {
      record.child.kill(signal);
      signalled.push(record.pid);
      return;
    }
    if (record.startTime === undefined) return;
    if (current === undefined) {
      unverifiable.set(record, this.survivorOf(record, undefined));
      return;
    }
    const info = current.get(record.pid);
    if (info?.startTime !== record.startTime) {
      record.gone = true;
      return;
    }
    try {
      this.signaller.kill(record.pid, signal);
      signalled.push(record.pid);
    } catch (error) {
      this.onError(error);
    }
  }

  private async killWindows(
    signalled: number[],
    unverifiable: Map<OwnedRecord, Survivor>,
  ): Promise<void> {
    // A live root's PID cannot be reused while Node holds its process handle.
    const roots = this.records.filter((record) => record.root && handleAlive(record.child));
    await Promise.all(
      roots.map(async (record) => {
        await this.signaller.killTree(record.pid);
        signalled.push(record.pid);
      }),
    );
    // Re-parented descendants are not reached by /T: kill each still-alive owned PID.
    const current = await this.freshSnapshot();
    for (const record of this.records) {
      if (record.gone) continue;
      this.signalVerified(record, 'SIGKILL', current, signalled, unverifiable);
    }
  }

  private async killPosix(
    signalled: number[],
    unverifiable: Map<OwnedRecord, Survivor>,
  ): Promise<void> {
    const groups = this.signalGroups('SIGTERM', await this.freshSnapshot(), signalled);
    let current = await this.freshSnapshot();
    for (const record of this.records) {
      if (record.gone || (record.pgid !== undefined && groups.has(record.pgid))) continue;
      this.signalVerified(record, 'SIGTERM', current, signalled, unverifiable);
    }

    const deadline = Date.now() + this.termGraceMs;
    while (Date.now() < deadline && this.anyAlive(current)) {
      await delay(100);
      current = await this.freshSnapshot();
    }
    if (!this.anyAlive(current)) return;

    current = await this.freshSnapshot();
    this.signalGroups('SIGKILL', current, signalled);
    current = await this.freshSnapshot();
    for (const record of this.records) {
      if (record.gone) continue;
      this.signalVerified(record, 'SIGKILL', current, signalled, unverifiable);
    }
  }

  /** Signals owned process groups whose leader's identity is confirmed. Returns their IDs. */
  private signalGroups(
    signal: NodeJS.Signals,
    current: ReadonlyMap<number, ProcessInfo> | undefined,
    signalled: number[],
  ): Set<number> {
    const groups = new Set<number>();
    for (const record of this.records) {
      if (record.gone || record.pgid !== record.pid) continue;
      const confirmed =
        handleAlive(record.child) ||
        (record.startTime !== undefined && current?.get(record.pid)?.startTime === record.startTime);
      if (!confirmed) continue;
      try {
        this.signaller.killGroup(record.pid, signal);
        signalled.push(-record.pid);
        groups.add(record.pid);
      } catch (error) {
        this.onError(error);
      }
    }
    return groups;
  }

  private anyAlive(current: ReadonlyMap<number, ProcessInfo> | undefined): boolean {
    if (current === undefined) return true;
    return this.records.some((record) => this.isAlive(record, current));
  }

  private isAlive(record: OwnedRecord, current: ReadonlyMap<number, ProcessInfo>): boolean {
    if (record.startTime === undefined) return handleAlive(record.child);
    return current.get(record.pid)?.startTime === record.startTime;
  }

  private survivorOf(record: OwnedRecord, commandLine: string | undefined): Survivor {
    return { pid: record.pid, startTime: record.startTime, service: record.service, commandLine };
  }

  private async verify(
    unverifiable: Map<OwnedRecord, Survivor>,
  ): Promise<{ survivors: Survivor[]; busyPorts: number[] }> {
    const deadline = Date.now() + this.verifyTimeoutMs;
    let alive: OwnedRecord[];
    let busyPorts: number[];
    for (;;) {
      const current = await this.freshSnapshot();
      if (current === undefined) {
        alive = [];
        for (const record of this.records) {
          if (!unverifiable.has(record)) unverifiable.set(record, this.survivorOf(record, undefined));
        }
      } else {
        alive = this.records.filter(
          (record) => !unverifiable.has(record) && this.isAlive(record, current),
        );
      }
      busyPorts = await this.busyOwnedPorts();
      if ((alive.length === 0 && busyPorts.length === 0) || Date.now() >= deadline) break;
      await delay(100);
    }
    const survivors = await Promise.all(
      alive.map(async (record) => {
        let commandLine: string | undefined;
        try {
          commandLine = await this.table.commandLine(record.pid);
        } catch {
          commandLine = undefined;
        }
        return this.survivorOf(record, commandLine);
      }),
    );
    return { survivors, busyPorts };
  }

  private async busyOwnedPorts(): Promise<number[]> {
    if (this.ports.size === 0) return [];
    try {
      const listening = new Set((await this.table.listeners(new Set())).map((entry) => entry.port));
      return [...this.ports.keys()].filter((port) => listening.has(port));
    } catch (error) {
      this.onError(error);
      return [...this.ports.keys()];
    }
  }
}
