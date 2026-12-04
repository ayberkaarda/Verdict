// Process-table abstractions used by the ProcessTracker and the AppLauncher (SPEC §4.5, ADR-0004).

export interface ProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  /**
   * Opaque start time as a decimal string: clock ticks since boot on Linux, FILETIME (UTC) on
   * Windows. Together with the PID it identifies a process; a reused PID has another start time.
   */
  readonly startTime: string;
  /** Process group (Linux only). */
  readonly pgid?: number;
}

export interface ListenerInfo {
  readonly port: number;
  /** Owning PID, when the OS reports it to this user. */
  readonly pid: number | undefined;
}

export interface ProcessTable {
  /** Every process visible to this user. */
  snapshot(): Promise<ProcessInfo[]>;
  /**
   * One process. Resolves `undefined` if it does not exist; rejects if its identity cannot be
   * established (callers must then not signal it).
   */
  get(pid: number): Promise<ProcessInfo | undefined>;
  /**
   * TCP listeners. With `pids`, owners are looked up only for those PIDs (other listeners are
   * still listed, with `pid` left undefined where the platform makes that cheaper).
   */
  listeners(pids?: ReadonlySet<number>): Promise<ListenerInfo[]>;
  /** Command line of a process, if readable. */
  commandLine(pid: number): Promise<string | undefined>;
  /** Releases helper processes. */
  dispose(): Promise<void>;
}

/** Signals used by teardown; injectable so tests can observe them without killing anything. */
export interface ProcessSignaller {
  /** Windows: `taskkill /pid <pid> /T /F`. */
  killTree(pid: number): Promise<void>;
  kill(pid: number, signal: NodeJS.Signals): void;
  /** Linux: signals the process group `pgid`. */
  killGroup(pgid: number, signal: NodeJS.Signals): void;
}

export function compareStartTimes(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
