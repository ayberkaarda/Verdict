import { describe, expect, it } from 'vitest';
import {
  ProcessTracker,
  type ListenerInfo,
  type ProcessInfo,
  type ProcessScan,
  type ProcessSignaller,
  type ProcessTable,
} from '../../src/process/index.js';

/** A scripted process table: each call to snapshot() returns the current `processes`. */
class FakeTable implements ProcessTable {
  processes: ProcessInfo[] = [];
  ports: ListenerInfo[] = [];
  failSnapshots = false;
  /** Every read after this is set never answers (a hung `ps` or CIM query). */
  hang = false;
  /** PIDs that exist but whose identity cannot be read. */
  unreadable = new Set<number>();
  /** Runs at the start of every get(): lets a test change the OS state at the last moment. */
  beforeGet: ((pid: number) => void) | undefined;

  snapshot(): Promise<ProcessInfo[]> {
    if (this.hang) return new Promise<never>(() => undefined);
    if (this.failSnapshots) return Promise.reject(new Error('access denied'));
    return Promise.resolve([...this.processes]);
  }
  async scan(): Promise<ProcessScan> {
    return { processes: await this.snapshot(), unreadable: new Set(this.unreadable) };
  }
  get(pid: number): Promise<ProcessInfo | undefined> {
    if (this.hang) return new Promise<never>(() => undefined);
    this.beforeGet?.(pid);
    if (this.failSnapshots || this.unreadable.has(pid)) {
      return Promise.reject(new Error('identity unreadable'));
    }
    return Promise.resolve(this.processes.find((info) => info.pid === pid));
  }
  listeners(): Promise<ListenerInfo[]> {
    if (this.hang) return new Promise<never>(() => undefined);
    return Promise.resolve([...this.ports]);
  }
  commandLine(): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }
  dispose(): Promise<void> {
    return Promise.resolve();
  }
}

/** Records signals; a killed PID disappears from the fake table. */
function recordingSignaller(table: FakeTable): { signaller: ProcessSignaller; calls: string[] } {
  const calls: string[] = [];
  const remove = (pid: number): void => {
    table.processes = table.processes.filter((info) => info.pid !== pid);
  };
  return {
    calls,
    signaller: {
      killTree(pid) {
        calls.push(`tree:${String(pid)}`);
        remove(pid);
        return Promise.resolve();
      },
      kill(pid, signal) {
        calls.push(`kill:${String(pid)}:${signal}`);
        remove(pid);
      },
      killGroup(pgid, signal) {
        calls.push(`group:${String(pgid)}:${signal}`);
        table.processes = table.processes.filter((info) => info.pgid !== pgid);
      },
    },
  };
}

const platforms = ['win32', 'linux'] as const;

describe('ProcessTracker', () => {
  it.each(platforms)('never signals a recorded PID whose start time no longer matches (%s)', async (platform) => {
    const table = new FakeTable();
    // PID 4242 was recorded with start time 100; the OS has since reused it for another process.
    table.processes = [{ pid: 4242, ppid: 1, startTime: '200', pgid: 4242 }];
    const { signaller, calls } = recordingSignaller(table);
    const tracker = new ProcessTracker({ table, platform, signaller, verifyTimeoutMs: 0 });
    tracker.adoptRecorded({ pid: 4242, startTime: '100', pgid: 4242 }, 'web');

    const report = await tracker.teardown();
    expect(calls).toEqual([]);
    expect(report.signalled).toEqual([]);
    expect(report.survivors).toEqual([]);
    expect(table.processes).toHaveLength(1);
  });

  it.each(platforms)(
    'never signals a PID or its group whose identity changes between sampling and signalling (%s)',
    async (platform) => {
      const table = new FakeTable();
      // Every snapshot still shows the recorded process: the reuse happens after the last sample.
      table.processes = [{ pid: 4242, ppid: 1, startTime: '100', pgid: 4242 }];
      const { signaller, calls } = recordingSignaller(table);
      const tracker = new ProcessTracker({ table, platform, signaller, verifyTimeoutMs: 0 });
      tracker.adoptRecorded({ pid: 4242, startTime: '100', pgid: 4242 }, 'web');
      table.beforeGet = (pid) => {
        if (pid !== 4242) return;
        table.processes = [{ pid: 4242, ppid: 1, startTime: '200', pgid: 4242 }];
      };

      const report = await tracker.teardown();
      expect(calls.filter((call) => call.includes('4242'))).toEqual([]);
      expect(report.signalled).toEqual([]);
      expect(report.survivors).toEqual([]);
      expect(table.processes).toEqual([{ pid: 4242, ppid: 1, startTime: '200', pgid: 4242 }]);
    },
  );

  it.each(platforms)(
    'reports a target whose identity cannot be re-read right before the signal (%s)',
    async (platform) => {
      const table = new FakeTable();
      table.processes = [{ pid: 4242, ppid: 1, startTime: '100', pgid: 4242 }];
      const { signaller, calls } = recordingSignaller(table);
      const tracker = new ProcessTracker({ table, platform, signaller, verifyTimeoutMs: 0 });
      tracker.adoptRecorded({ pid: 4242, startTime: '100', pgid: 4242 }, 'web');
      // Snapshots still list it, but its identity can no longer be read.
      table.beforeGet = (pid) => {
        if (pid === 4242) table.unreadable.add(pid);
      };

      const report = await tracker.teardown();
      expect(calls).toEqual([]);
      expect(report.unverifiable.map((entry) => entry.pid)).toEqual([4242]);
      expect(report.survivors).toEqual([]);
    },
  );

  it.each(platforms)(
    'keeps an owned process with unreadable identity as unverifiable instead of gone (%s)',
    async (platform) => {
      const table = new FakeTable();
      table.processes = [{ pid: 4242, ppid: 1, startTime: '100', pgid: 4242 }];
      const { signaller, calls } = recordingSignaller(table);
      const tracker = new ProcessTracker({ table, platform, signaller, verifyTimeoutMs: 0 });
      tracker.adoptRecorded({ pid: 4242, startTime: '100', pgid: 4242 }, 'web');
      // The process is still there, but the table cannot read its start time any more.
      table.processes = [];
      table.unreadable.add(4242);

      const report = await tracker.teardown();
      expect(calls).toEqual([]);
      expect(report.unverifiable.map((entry) => entry.pid)).toEqual([4242]);
      expect(report.survivors).toEqual([]);
    },
  );

  it.each(platforms)('signals a recorded PID whose start time still matches (%s)', async (platform) => {
    const table = new FakeTable();
    table.processes = [{ pid: 4242, ppid: 1, startTime: '100', pgid: 4242 }];
    const { signaller, calls } = recordingSignaller(table);
    const tracker = new ProcessTracker({ table, platform, signaller, verifyTimeoutMs: 0 });
    tracker.adoptRecorded({ pid: 4242, startTime: '100', pgid: 4242 }, 'web');

    const report = await tracker.teardown();
    expect(calls).toEqual(platform === 'win32' ? ['kill:4242:SIGKILL'] : ['group:4242:SIGTERM']);
    expect(report.survivors).toEqual([]);
  });

  it('owns descendants by parent link and start time, and keeps them after the parent exits', async () => {
    const table = new FakeTable();
    table.processes = [
      { pid: 10, ppid: 1, startTime: '100' },
      { pid: 11, ppid: 10, startTime: '150' },
      { pid: 12, ppid: 11, startTime: '160' },
      // Older than PID 10: its parent was an earlier process that had the same PID.
      { pid: 13, ppid: 10, startTime: '50' },
      { pid: 14, ppid: 2, startTime: '170' },
    ];
    const { signaller, calls } = recordingSignaller(table);
    const tracker = new ProcessTracker({ table, platform: 'win32', signaller, verifyTimeoutMs: 0 });
    tracker.adoptRecorded({ pid: 10, startTime: '100' }, 'web');
    await tracker.sample();
    expect(tracker.owned().map((owned) => owned.pid)).toEqual([10, 11, 12]);

    // The middle process exits; the grandchild (re-parented) stays owned.
    table.processes = table.processes.filter((info) => info.pid !== 11);
    await tracker.sample();
    expect(tracker.isOwned(12, '160')).toBe(true);

    const report = await tracker.teardown();
    expect(calls.sort()).toEqual(['kill:10:SIGKILL', 'kill:12:SIGKILL']);
    expect(table.processes.map((info) => info.pid).sort()).toEqual([13, 14]);
    expect(report.survivors).toEqual([]);
  });

  it('does not adopt a child of a reused parent PID', async () => {
    const table = new FakeTable();
    table.processes = [{ pid: 10, ppid: 1, startTime: '100' }];
    const tracker = new ProcessTracker({ table, platform: 'linux', verifyTimeoutMs: 0 });
    tracker.adoptRecorded({ pid: 10, startTime: '100' }, 'web');
    // PID 10 exits and is reused by an unrelated process that starts a child.
    table.processes = [
      { pid: 10, ppid: 1, startTime: '300' },
      { pid: 20, ppid: 10, startTime: '310' },
    ];
    await tracker.sample();
    expect(tracker.owned().map((owned) => owned.pid)).toEqual([10]);
  });

  it('does not admit a new process whose parent PID is no longer alive', async () => {
    const table = new FakeTable();
    table.processes = [{ pid: 10, ppid: 1, startTime: '100' }];
    const { signaller, calls } = recordingSignaller(table);
    const tracker = new ProcessTracker({ table, platform: 'win32', signaller, verifyTimeoutMs: 0 });
    tracker.adoptRecorded({ pid: 10, startTime: '100' }, 'web');
    await tracker.sample();
    // PID 10 exits. An unrelated process reused PID 10, started PID 30 and exited too: PID 30 keeps
    // the stale parent PID 10 although it never descended from the owned process.
    table.processes = [{ pid: 30, ppid: 10, startTime: '400' }];
    await tracker.sample();
    expect(tracker.owned().map((owned) => owned.pid)).toEqual([10]);

    await tracker.teardown();
    expect(calls).toEqual([]);
    expect(table.processes.map((info) => info.pid)).toEqual([30]);
  });

  it('keeps a descendant admitted while its parent was alive', async () => {
    const table = new FakeTable();
    table.processes = [
      { pid: 10, ppid: 1, startTime: '100' },
      { pid: 11, ppid: 10, startTime: '150' },
    ];
    const tracker = new ProcessTracker({ table, platform: 'win32', verifyTimeoutMs: 0 });
    tracker.adoptRecorded({ pid: 10, startTime: '100' }, 'web');
    await tracker.sample();
    table.processes = [{ pid: 11, ppid: 10, startTime: '150' }];
    await tracker.sample();
    expect(tracker.isOwned(11, '150')).toBe(true);
    expect(tracker.ownerOf(11, '150')?.service).toBe('web');
  });

  it('reports processes whose identity cannot be read instead of signalling them', async () => {
    const table = new FakeTable();
    table.processes = [{ pid: 4242, ppid: 1, startTime: '100' }];
    const { signaller, calls } = recordingSignaller(table);
    const errors: unknown[] = [];
    const tracker = new ProcessTracker({
      table,
      platform: 'win32',
      signaller,
      verifyTimeoutMs: 0,
      onError: (error) => errors.push(error),
    });
    tracker.adoptRecorded({ pid: 4242, startTime: '100' }, 'web');
    table.failSnapshots = true;
    const report = await tracker.teardown();
    expect(calls).toEqual([]);
    expect(report.unverifiable.map((entry) => entry.pid)).toEqual([4242]);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('records owned ports and reports them while they stay busy', async () => {
    const table = new FakeTable();
    table.processes = [{ pid: 10, ppid: 1, startTime: '100' }];
    table.ports = [
      { port: 5173, pid: 10 },
      { port: 5432, pid: 99 },
    ];
    // A signaller that does nothing: the process and its port survive.
    const signaller: ProcessSignaller = {
      killTree: () => Promise.resolve(),
      kill: () => undefined,
      killGroup: () => undefined,
    };
    const tracker = new ProcessTracker({ table, platform: 'win32', signaller, verifyTimeoutMs: 0 });
    tracker.adoptRecorded({ pid: 10, startTime: '100' }, 'web');
    expect((await tracker.ownedListeners()).map((entry) => entry.port)).toEqual([5173]);
    const report = await tracker.teardown();
    expect(report.busyPorts).toEqual([5173]);
    expect(report.survivors.map((entry) => entry.pid)).toEqual([10]);
  });

  it.each(platforms)(
    'returns at its deadline with the targets it could not verify, instead of blocking (%s)',
    async (platform) => {
      const table = new FakeTable();
      table.processes = [{ pid: 4242, ppid: 1, startTime: '100', pgid: 4242 }];
      table.ports = [{ port: 5173, pid: 4242 }];
      const { signaller, calls } = recordingSignaller(table);
      const tracker = new ProcessTracker({ table, platform, signaller });
      tracker.adoptRecorded({ pid: 4242, startTime: '100', pgid: 4242 }, 'web');
      await tracker.ownedListeners();
      table.hang = true;

      const started = Date.now();
      const report = await tracker.teardown({ timeoutMs: 150 });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(report.timedOut).toBe(true);
      expect(report.unverifiable).toEqual([
        { pid: 4242, startTime: '100', service: 'web', commandLine: undefined },
      ]);
      expect(report.survivors).toEqual([]);
      // The port could not be checked either: it is reported, not assumed free.
      expect(report.busyPorts).toEqual([5173]);
      expect(calls).toEqual([]);
    },
  );

  it('reports no timeout when teardown finishes before its deadline', async () => {
    const table = new FakeTable();
    table.processes = [{ pid: 4242, ppid: 1, startTime: '100', pgid: 4242 }];
    const { signaller } = recordingSignaller(table);
    const tracker = new ProcessTracker({ table, platform: 'win32', signaller });
    tracker.adoptRecorded({ pid: 4242, startTime: '100', pgid: 4242 }, 'web');
    const report = await tracker.teardown({ timeoutMs: 5_000 });
    expect(report.timedOut).toBe(false);
    expect(report.unverifiable).toEqual([]);
    expect(table.processes).toEqual([]);
  });
});
