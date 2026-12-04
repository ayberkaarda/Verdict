// Process-table abstractions used by the ProcessTracker and the AppLauncher (SPEC §4.5, ADR-0004).

export interface ProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  /**
   * Opaque start time as a decimal string: clock ticks since boot on Linux, FILETIME (UTC) on
   * Windows. Together with the PID it identifies a process; a reused PID has another start time.
   * Never a placeholder: a process whose start time cannot be read is reported as unreadable.
   */
  readonly startTime: string;
  /** Process group (Linux only). */
  readonly pgid?: number;
}

/** One pass over the process table. */
export interface ProcessScan {
  /** Processes whose identity (parent and start time) was read. */
  readonly processes: readonly ProcessInfo[];
  /**
   * PIDs that exist but whose identity could not be read. They have not exited: callers must
   * neither treat them as gone nor signal them.
   */
  readonly unreadable: ReadonlySet<number>;
}

export interface ListenerInfo {
  readonly port: number;
  /** Owning PID, when the OS reports it to this user. */
  readonly pid: number | undefined;
  /** Local address as reported by the OS, e.g. `127.0.0.1`, `0.0.0.0`, `::1` or `::`. */
  readonly address?: string;
  readonly family?: 4 | 6;
}

export interface ProcessTable {
  /** Every process visible to this user whose identity could be read. */
  snapshot(): Promise<ProcessInfo[]>;
  /** Like {@link snapshot}, but also reports processes whose identity could not be read. */
  scan?(): Promise<ProcessScan>;
  /**
   * One process. Resolves `undefined` if it does not exist; rejects if its identity cannot be
   * established (callers must then not signal it).
   */
  get(pid: number): Promise<ProcessInfo | undefined>;
  /**
   * Several processes in one query. A PID missing from both lists does not exist; a PID in
   * `unreadable` exists but its identity cannot be established. Rejects if the query fails.
   */
  getMany?(pids: readonly number[]): Promise<ProcessScan>;
  /**
   * TCP listeners. With `pids`, owners are looked up only for those PIDs (other listeners are
   * still listed, with `pid` left undefined where the platform makes that cheaper).
   */
  listeners(pids?: ReadonlySet<number>): Promise<ListenerInfo[]>;
  /** Command line of a process, if readable. */
  commandLine(pid: number): Promise<string | undefined>;
  /** Command line split into its arguments, with argument boundaries intact, if readable. */
  commandArgs?(pid: number): Promise<string[] | undefined>;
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

/** Scans `table`, falling back to {@link ProcessTable.snapshot} for tables without `scan`. */
export async function scanTable(table: ProcessTable): Promise<ProcessScan> {
  if (table.scan !== undefined) return table.scan();
  return { processes: await table.snapshot(), unreadable: new Set() };
}

/**
 * Reads the identities of `pids` at once: one query where the table supports it, otherwise one
 * {@link ProcessTable.get} per PID, in parallel, with a failed read reported as unreadable.
 */
export async function readIdentities(
  table: ProcessTable,
  pids: readonly number[],
): Promise<ProcessScan> {
  const unique = [...new Set(pids)];
  if (unique.length === 0) return { processes: [], unreadable: new Set() };
  if (table.getMany !== undefined) return table.getMany(unique);
  const processes: ProcessInfo[] = [];
  const unreadable = new Set<number>();
  await Promise.all(
    unique.map(async (pid) => {
      try {
        const info = await table.get(pid);
        if (info !== undefined) processes.push(info);
      } catch {
        unreadable.add(pid);
      }
    }),
  );
  return { processes, unreadable };
}
