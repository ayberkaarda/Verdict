// ProcessTracker (SPEC §4.5, ADR-0004): owns every process Verdict started and every descendant it
// observed while the run was active, and tears them down without ever signalling a reused PID.
//
// - Ownership starts at creation: a spawned PID is recorded with its start time.
// - Every 500 ms the descendant tree is sampled. A new process becomes owned (by PID + start time)
//   only while its parent is alive and still carries the owned identity; once owned it stays owned
//   after its parent exits.
// - Teardown: Windows `taskkill /T /F` for every live root in parallel, then a kill for every owned
//   PID still alive;
//   Linux SIGTERM to owned process groups, SIGKILL after a grace period. Direct children are
//   signalled through their ChildProcess handle. Every numeric PID or group signal is preceded by
//   a fresh read of that PID's identity (independent targets are read in one batched query and
//   signalled synchronously right after it); a mismatch skips the signal, an unreadable identity
//   is reported as unverifiable.
// - Verification: each owned PID must be gone (or carry another start time) and each owned port
//   must be free. Survivors and unverifiable processes are reported, never ignored.
// - Deadline: the caller may bound teardown (the orchestrator passes what is left of its cancel
//   budget). At the deadline the report is returned with every owned process not yet verified
//   gone as unverifiable and every owned port not yet verified free as busy; the kill steps
//   already under way still finish in the background.

import type { ChildProcess } from 'node:child_process';
import { systemSignaller } from './process-table.js';
import {
  compareStartTimes,
  readIdentities,
  scanTable,
  type ListenerInfo,
  type ProcessInfo,
  type ProcessScan,
  type ProcessSignaller,
  type ProcessTable,
} from './types.js';

export const SAMPLE_INTERVAL_MS = 500;
export const TERM_GRACE_MS = 1500;
/** Poll interval while teardown waits for processes to exit and ports to close. */
export const VERIFY_POLL_MS = 25;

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
  /** Start time of the owning process, re-read when the listener was matched. */
  readonly startTime?: string;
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
  /** Owned ports still listening after teardown (or not verified free by its deadline). */
  readonly busyPorts: readonly number[];
  readonly durationMs: number;
  /** The deadline passed before every target was verified; see `unverifiable`, `busyPorts`. */
  readonly timedOut: boolean;
}

export interface TeardownOptions {
  /** Longest teardown may take, in milliseconds. Default: no limit beyond its own timeouts. */
  readonly timeoutMs?: number;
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
  /** Confirmed exited: seen missing (or with another start time) in a later sample. */
  gone: boolean;
}

type Unverifiable = Map<OwnedRecord, Survivor>;

/** Outcome of re-reading a record's identity immediately before a signal. */
type Identity =
  | { readonly kind: 'confirmed'; readonly info: ProcessInfo | undefined }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unreadable' };

function handleAlive(child: ChildProcess | undefined): child is ChildProcess {
  return child?.exitCode === null && child.signalCode === null;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const keyOf = (pid: number, startTime: string): string => `${String(pid)}@${startTime}`;

export class ProcessTracker {
  private readonly table: ProcessTable;
  private readonly platform: NodeJS.Platform;
  private readonly intervalMs: number;
  private readonly signaller: ProcessSignaller;
  private readonly termGraceMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly onError: (error: unknown) => void;

  private readonly records: OwnedRecord[] = [];
  private readonly keys = new Map<string, OwnedRecord>();
  private readonly ports = new Map<number, string>();
  private timer: NodeJS.Timeout | undefined;
  private sampling: Promise<void> | undefined;
  private closed = false;
  /** Epoch milliseconds at which a running teardown stops waiting. */
  private deadline = Number.POSITIVE_INFINITY;

  constructor(options: ProcessTrackerOptions) {
    this.table = options.table;
    this.platform = options.platform ?? process.platform;
    this.intervalMs = options.intervalMs ?? SAMPLE_INTERVAL_MS;
    this.signaller = options.signaller ?? systemSignaller;
    this.termGraceMs = options.termGraceMs ?? TERM_GRACE_MS;
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 2000;
    this.onError = options.onError ?? (() => undefined);
  }

  /** True once teardown has started; no process can be adopted any more. */
  isClosed(): boolean {
    return this.closed;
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
    const key = keyOf(process.pid, process.startTime);
    if (this.keys.has(key)) return;
    const record: OwnedRecord = {
      pid: process.pid,
      startTime: process.startTime,
      pgid: process.pgid,
      service,
      root: false,
      child: undefined,
      gone: false,
    };
    this.keys.set(key, record);
    this.records.push(record);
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
    return this.keys.has(keyOf(pid, startTime));
  }

  /** The owned process with this identity, if any. */
  ownerOf(pid: number, startTime: string): OwnedProcess | undefined {
    const record = this.keys.get(keyOf(pid, startTime));
    return record === undefined ? undefined : this.view(record);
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

  /**
   * Listeners whose owning process is owned (optionally for one service), each matched by PID and
   * a freshly read start time; records them as owned ports.
   */
  async ownedListeners(service?: string): Promise<OwnedListener[]> {
    const candidates = this.records.filter(
      (record) => !record.gone && (service === undefined || record.service === service),
    );
    if (candidates.length === 0) return [];
    const byPid = new Map<number, OwnedRecord[]>();
    for (const record of candidates) byPid.set(record.pid, [...(byPid.get(record.pid) ?? []), record]);
    const listeners = await this.table.listeners(new Set(byPid.keys()));
    const owners = listeners.flatMap((listener) =>
      listener.pid !== undefined && byPid.has(listener.pid) ? [listener.pid] : [],
    );
    const identities = new Map<number, ProcessInfo>();
    try {
      const scan = await readIdentities(this.table, owners);
      for (const info of scan.processes) identities.set(info.pid, info);
    } catch (error) {
      this.onError(error);
    }
    const result: OwnedListener[] = [];
    for (const listener of listeners) {
      const pid = listener.pid;
      const records = pid === undefined ? undefined : byPid.get(pid);
      if (pid === undefined || records === undefined) continue;
      const info = identities.get(pid);
      const owner = records.find((record) =>
        record.startTime === undefined
          ? handleAlive(record.child)
          : info?.startTime === record.startTime,
      );
      if (owner === undefined) continue;
      this.ports.set(listener.port, owner.service);
      const startTime = owner.startTime ?? info?.startTime;
      result.push({
        ...listener,
        pid,
        service: owner.service,
        ...(startTime === undefined ? {} : { startTime }),
      });
    }
    return result;
  }

  /**
   * Stops sampling, kills every owned process and verifies that they and their ports are gone.
   * With `timeoutMs`, returns at the deadline even if a process-table read hangs: what was not
   * verified by then is reported as unverifiable (processes) or busy (ports), never as gone.
   */
  async teardown(options: TeardownOptions = {}): Promise<TeardownReport> {
    const started = Date.now();
    this.deadline =
      options.timeoutMs === undefined
        ? Number.POSITIVE_INFINITY
        : started + Math.max(0, options.timeoutMs);
    this.stop();
    this.closed = true;
    const signalled: number[] = [];
    const unverifiable: Unverifiable = new Map();
    const work = this.runTeardown(signalled, unverifiable);
    if (this.deadline === Number.POSITIVE_INFINITY) {
      const { survivors, busyPorts } = await work;
      return this.report(started, signalled, survivors, unverifiable, busyPorts, false);
    }
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<undefined>((resolve) => {
      timer = setTimeout(
        () => {
          resolve(undefined);
        },
        Math.max(0, this.deadline - Date.now()),
      );
    });
    const result = await Promise.race([work, expired]);
    clearTimeout(timer);
    if (result !== undefined) {
      return this.report(
        started,
        signalled,
        result.survivors,
        unverifiable,
        result.busyPorts,
        false,
      );
    }
    // The kill steps under way keep running; their errors are reported, not thrown.
    work.catch(this.onError);
    for (const record of this.records) {
      if (!record.gone) this.markUnverifiable(record, unverifiable);
    }
    return this.report(started, signalled, [], unverifiable, [...this.ports.keys()], true);
  }

  private async runTeardown(
    signalled: number[],
    unverifiable: Unverifiable,
  ): Promise<{ survivors: Survivor[]; busyPorts: number[] }> {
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
    if (this.platform === 'win32') await this.killWindows(signalled, unverifiable);
    else await this.killPosix(signalled, unverifiable);
    return this.verify(unverifiable);
  }

  private report(
    started: number,
    signalled: readonly number[],
    survivors: readonly Survivor[],
    unverifiable: Unverifiable,
    busyPorts: readonly number[],
    timedOut: boolean,
  ): TeardownReport {
    return {
      signalled: [...signalled],
      survivors,
      unverifiable: [...unverifiable.values()],
      busyPorts,
      durationMs: Date.now() - started,
      timedOut,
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
    this.keys.set(keyOf(info.pid, info.startTime), record);
  }

  private async takeSample(): Promise<void> {
    const scan = await scanTable(this.table);
    const alive = new Map(scan.processes.map((info) => [info.pid, info]));

    for (const record of this.records) {
      // An unreadable identity says nothing about whether the process exited.
      if (scan.unreadable.has(record.pid)) continue;
      const current = alive.get(record.pid);
      if (record.startTime === undefined) {
        if (current !== undefined && handleAlive(record.child)) this.fill(record, current);
        else if (!handleAlive(record.child)) record.gone = true;
        continue;
      }
      if (current?.startTime !== record.startTime) record.gone = true;
    }

    // Walk to a fixed point so grandchildren that appeared in the same sample are found too.
    let added = true;
    while (added) {
      added = false;
      for (const info of scan.processes) {
        if (info.pid === process.pid || this.keys.has(keyOf(info.pid, info.startTime))) continue;
        const parent = this.liveParentOf(info, alive);
        if (parent === undefined) continue;
        const record: OwnedRecord = {
          pid: info.pid,
          startTime: info.startTime,
          pgid: info.pgid,
          service: parent.service,
          root: false,
          child: undefined,
          gone: false,
        };
        this.keys.set(keyOf(info.pid, info.startTime), record);
        this.records.push(record);
        added = true;
      }
    }
  }

  /**
   * The owned record that is `info`'s parent. The parent must be alive in this very sample with
   * its recorded identity (or be a direct child whose handle is still open), and must have started
   * no later than `info`. A PPID that points at an exited or reused process never matches: on
   * Windows a process keeps the PPID of a parent long gone, which may have reused an owned PID.
   */
  private liveParentOf(
    info: ProcessInfo,
    alive: ReadonlyMap<number, ProcessInfo>,
  ): OwnedRecord | undefined {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const record = this.records[i];
      if (record?.pid !== info.ppid || record.gone) continue;
      if (record.startTime === undefined) {
        if (handleAlive(record.child)) return record;
        continue;
      }
      if (alive.get(record.pid)?.startTime !== record.startTime) continue;
      if (compareStartTimes(info.startTime, record.startTime) >= 0) return record;
    }
    return undefined;
  }

  private async freshScan(): Promise<ProcessScan | undefined> {
    try {
      return await scanTable(this.table);
    } catch (error) {
      this.onError(error);
      return undefined;
    }
  }

  /** Re-reads `record`'s identity right before a numeric signal. */
  private async identify(record: OwnedRecord): Promise<Identity> {
    return (await this.identifyAll([record])).get(record) ?? { kind: 'unreadable' };
  }

  /** Re-reads the identities of `records` in one query, right before they are signalled. */
  private async identifyAll(records: readonly OwnedRecord[]): Promise<Map<OwnedRecord, Identity>> {
    const result = new Map<OwnedRecord, Identity>();
    if (records.length === 0) return result;
    let scan: ProcessScan | undefined;
    try {
      scan = await readIdentities(
        this.table,
        records.map((record) => record.pid),
      );
    } catch (error) {
      this.onError(error);
    }
    const byPid = new Map(scan?.processes.map((info) => [info.pid, info]));
    for (const record of records) {
      if (scan === undefined || scan.unreadable.has(record.pid)) {
        result.set(record, { kind: 'unreadable' });
        continue;
      }
      const info = byPid.get(record.pid);
      if (info === undefined) {
        result.set(record, { kind: 'gone' });
      } else if (record.startTime === undefined) {
        // Only a direct child with an open handle has no start time yet; its PID cannot be reused.
        result.set(record, handleAlive(record.child) ? { kind: 'confirmed', info } : { kind: 'gone' });
      } else {
        result.set(
          record,
          info.startTime === record.startTime ? { kind: 'confirmed', info } : { kind: 'gone' },
        );
      }
    }
    return result;
  }

  private markUnverifiable(record: OwnedRecord, unverifiable: Unverifiable): void {
    if (!unverifiable.has(record)) unverifiable.set(record, this.survivorOf(record, undefined));
  }

  /**
   * Signals `record` only if its identity is confirmed: through its handle for a live direct
   * child, otherwise only if the start time read immediately before matches the recorded one.
   */
  private async signalVerified(
    record: OwnedRecord,
    signal: NodeJS.Signals,
    signalled: number[],
    unverifiable: Unverifiable,
  ): Promise<void> {
    if (handleAlive(record.child)) {
      record.child.kill(signal);
      signalled.push(record.pid);
      return;
    }
    if (record.startTime === undefined || unverifiable.has(record)) return;
    const identity = await this.identify(record);
    if (identity.kind === 'unreadable') {
      this.markUnverifiable(record, unverifiable);
      return;
    }
    if (identity.kind === 'gone') {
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

  /**
   * Like {@link signalVerified} for many records: live direct children through their handle, the
   * rest after one batched identity read, each signalled synchronously right after that read.
   */
  private async signalAll(
    records: readonly OwnedRecord[],
    signal: NodeJS.Signals,
    signalled: number[],
    unverifiable: Unverifiable,
  ): Promise<void> {
    const byPid: OwnedRecord[] = [];
    for (const record of records) {
      if (handleAlive(record.child)) {
        record.child.kill(signal);
        signalled.push(record.pid);
      } else if (record.startTime !== undefined && !unverifiable.has(record)) {
        byPid.push(record);
      }
    }
    const identities = await this.identifyAll(byPid);
    for (const record of byPid) {
      const identity = identities.get(record);
      if (identity === undefined || identity.kind === 'unreadable') {
        this.markUnverifiable(record, unverifiable);
        continue;
      }
      if (identity.kind === 'gone') {
        record.gone = true;
        continue;
      }
      try {
        this.signaller.kill(record.pid, signal);
        signalled.push(record.pid);
      } catch (error) {
        this.onError(error);
      }
    }
  }

  /** Marks records that a fresh scan shows as exited, so they need no identity read. */
  private markExited(scan: ProcessScan | undefined): void {
    if (scan === undefined) return;
    const alive = new Map(scan.processes.map((info) => [info.pid, info]));
    for (const record of this.records) {
      if (record.gone || record.startTime === undefined || scan.unreadable.has(record.pid)) continue;
      if (alive.get(record.pid)?.startTime !== record.startTime) record.gone = true;
    }
  }

  private async killWindows(signalled: number[], unverifiable: Unverifiable): Promise<void> {
    // A live root's PID cannot be reused while Node holds its process handle. The tree kill still
    // goes out only after its identity was re-read; otherwise the handle alone is used.
    const roots = this.records.filter((record) => record.root && handleAlive(record.child));
    const identities = await this.identifyAll(roots);
    await Promise.all(
      roots.map(async (record) => {
        const identity = identities.get(record);
        if (identity?.kind === 'confirmed') {
          await this.signaller.killTree(record.pid);
        } else if (handleAlive(record.child)) {
          record.child.kill('SIGKILL');
        } else {
          return;
        }
        signalled.push(record.pid);
      }),
    );
    // Re-parented descendants are not reached by /T: kill each still-alive owned PID.
    await this.signalAll(
      this.records.filter((record) => !record.gone),
      'SIGKILL',
      signalled,
      unverifiable,
    );
  }

  private async killPosix(signalled: number[], unverifiable: Unverifiable): Promise<void> {
    const groups = await this.signalGroups('SIGTERM', signalled, unverifiable);
    for (const record of this.records) {
      if (record.gone || (record.pgid !== undefined && groups.has(record.pgid))) continue;
      await this.signalVerified(record, 'SIGTERM', signalled, unverifiable);
    }

    const deadline = Math.min(Date.now() + this.termGraceMs, this.deadline);
    let current = await this.freshScan();
    while (Date.now() < deadline && this.anyAlive(current, unverifiable)) {
      await delay(100);
      current = await this.freshScan();
    }
    if (!this.anyAlive(current, unverifiable)) return;

    this.markExited(current);
    await this.signalGroups('SIGKILL', signalled, unverifiable);
    this.markExited(await this.freshScan());
    for (const record of this.records) {
      if (record.gone) continue;
      await this.signalVerified(record, 'SIGKILL', signalled, unverifiable);
    }
  }

  /**
   * Signals owned process groups whose leader, re-read immediately before, still carries its
   * recorded identity and leads the group. Returns the group IDs.
   */
  private async signalGroups(
    signal: NodeJS.Signals,
    signalled: number[],
    unverifiable: Unverifiable,
  ): Promise<Set<number>> {
    const groups = new Set<number>();
    for (const record of this.records) {
      if (record.gone || record.pgid !== record.pid || unverifiable.has(record)) continue;
      const identity = await this.identify(record);
      if (identity.kind === 'unreadable') {
        this.markUnverifiable(record, unverifiable);
        continue;
      }
      if (identity.kind === 'gone') {
        if (!handleAlive(record.child)) record.gone = true;
        continue;
      }
      if (identity.info?.pgid !== record.pid) continue;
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

  private anyAlive(current: ProcessScan | undefined, unverifiable: Unverifiable): boolean {
    if (current === undefined) return true;
    const alive = new Map(current.processes.map((info) => [info.pid, info]));
    return this.records.some(
      (record) => !unverifiable.has(record) && this.isAlive(record, alive, current.unreadable),
    );
  }

  private isAlive(
    record: OwnedRecord,
    alive: ReadonlyMap<number, ProcessInfo>,
    unreadable: ReadonlySet<number>,
  ): boolean {
    if (record.startTime === undefined) return handleAlive(record.child);
    if (!record.gone && unreadable.has(record.pid)) return true;
    return alive.get(record.pid)?.startTime === record.startTime;
  }

  private survivorOf(record: OwnedRecord, commandLine: string | undefined): Survivor {
    return { pid: record.pid, startTime: record.startTime, service: record.service, commandLine };
  }

  private async verify(
    unverifiable: Unverifiable,
  ): Promise<{ survivors: Survivor[]; busyPorts: number[] }> {
    const deadline = Math.min(Date.now() + this.verifyTimeoutMs, this.deadline);
    let alive: OwnedRecord[];
    let busyPorts: number[];
    for (;;) {
      // A record seen exited (or reused) can never come back: only the others are read again.
      const pending = this.records.filter((record) => !record.gone && !unverifiable.has(record));
      const [current, ports] = await Promise.all([
        this.readPending(pending),
        this.busyOwnedPorts(),
      ]);
      busyPorts = ports;
      alive = [];
      if (current === undefined) {
        for (const record of pending) this.markUnverifiable(record, unverifiable);
      } else {
        const byPid = new Map(current.processes.map((info) => [info.pid, info]));
        for (const record of pending) {
          // Alive with an identity that cannot be read: neither a survivor nor gone.
          if (record.startTime !== undefined && current.unreadable.has(record.pid)) {
            this.markUnverifiable(record, unverifiable);
            continue;
          }
          if (this.isAlive(record, byPid, current.unreadable)) alive.push(record);
          else if (record.startTime !== undefined) record.gone = true;
        }
      }
      if ((alive.length === 0 && busyPorts.length === 0) || Date.now() >= deadline) break;
      await delay(VERIFY_POLL_MS);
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

  /** Identities of the records with a start time; `undefined` if they could not be read. */
  private async readPending(pending: readonly OwnedRecord[]): Promise<ProcessScan | undefined> {
    try {
      return await readIdentities(
        this.table,
        pending.flatMap((record) => (record.startTime === undefined ? [] : [record.pid])),
      );
    } catch (error) {
      this.onError(error);
      return undefined;
    }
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
