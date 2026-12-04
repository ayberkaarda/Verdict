// Cancel acceptance (PHASES Phase 1, ADR-0004): a child starts a listening grandchild, waits at least
// one second so the 500 ms sampler observes it, then exits; teardown must still stop the
// re-parented grandchild and free its port, within 2 s. Runs in the single-worker timing project.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProcessTable, ProcessTracker, type ProcessTable } from '../../src/process/index.js';
import { fixture, isListening, waitFor } from './helpers.js';

const supported = process.platform === 'win32' || process.platform === 'linux';
let table: ProcessTable;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'verdict-teardown-'));
  if (supported) table = createProcessTable();
});

afterAll(async () => {
  if (supported) await table.dispose();
  await rm(dir, { recursive: true, force: true });
});

async function readInfo(file: string): Promise<{ pid: number; port: number } | undefined> {
  try {
    const [pid, port] = (await readFile(file, 'utf8')).trim().split(' ').map(Number);
    return pid !== undefined && port !== undefined && port > 0 ? { pid, port } : undefined;
  } catch {
    return undefined;
  }
}

describe.runIf(supported)('ProcessTracker teardown on this OS', () => {
  it('stops a re-parented grandchild by PID and start time and frees its port', async () => {
    const infoFile = path.join(dir, 'grandchild.txt');
    const tracker = new ProcessTracker({ table });
    const child = spawn(process.execPath, [fixture('parent.mjs'), infoFile, '1200'], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const exited = once(child, 'exit');
    await tracker.adopt(child, 'svc');
    tracker.start();

    const { pid, port } = await waitFor(() => readInfo(infoFile), 15_000, 'the grandchild');
    await exited;
    await tracker.sample();
    const grandchild = await table.get(pid);
    expect(grandchild, 'grandchild is running').toBeDefined();
    if (grandchild === undefined) return;
    expect(tracker.isOwned(pid, grandchild.startTime), 'grandchild is owned').toBe(true);
    expect(await isListening(port)).toBe(true);

    const started = Date.now();
    const report = await tracker.teardown();
    const elapsed = Date.now() - started;

    expect(report.survivors).toEqual([]);
    expect(report.unverifiable).toEqual([]);
    expect(report.busyPorts).toEqual([]);
    const after = await table.get(pid);
    expect(after?.startTime).not.toBe(grandchild.startTime);
    expect(await isListening(port)).toBe(false);
    expect(elapsed).toBeLessThanOrEqual(2000);
  }, 30_000);
});
