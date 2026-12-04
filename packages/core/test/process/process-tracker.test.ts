import { describe, expect, it } from 'vitest';
import {
  ProcessTracker,
  type ListenerInfo,
  type ProcessInfo,
  type ProcessSignaller,
  type ProcessTable,
} from '../../src/process/index.js';

/** A scripted process table: each call to snapshot() returns the current `processes`. */
class FakeTable implements ProcessTable {
  processes: ProcessInfo[] = [];
  ports: ListenerInfo[] = [];
  failSnapshots = false;

  snapshot(): Promise<ProcessInfo[]> {
    if (this.failSnapshots) return Promise.reject(new Error('access denied'));
    return Promise.resolve([...this.processes]);
  }
  get(pid: number): Promise<ProcessInfo | undefined> {
    return Promise.resolve(this.processes.find((info) => info.pid === pid));
  }
  listeners(): Promise<ListenerInfo[]> {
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
});
