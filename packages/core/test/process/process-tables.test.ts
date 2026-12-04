import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LinuxProcessTable,
  parseProcNetTcp,
  parseWindowsCommandLine,
  parseWindowsListenerLines,
  parseWindowsProcessLines,
} from '../../src/process/index.js';

let procRoot: string;

beforeAll(async () => {
  procRoot = await mkdtemp(path.join(tmpdir(), 'verdict-proc-'));
  const write = async (pid: string, stat: string): Promise<void> => {
    await mkdir(path.join(procRoot, pid), { recursive: true });
    await writeFile(path.join(procRoot, pid, 'stat'), stat);
  };
  await write('100', '100 (node) S 1 100 100 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 5000 0 0');
  // A stat file that cannot be parsed: the process exists but its identity is unknown.
  await write('101', 'garbage');
  // A stat path that cannot be read as a file.
  await mkdir(path.join(procRoot, '102', 'stat'), { recursive: true });
  // A zombie has exited.
  await write('103', '103 (node) Z 1 103 103 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 6000 0 0');
  await writeFile(path.join(procRoot, 'self'), '');
});

afterAll(async () => {
  await rm(procRoot, { recursive: true, force: true });
});

describe('Windows process table parsing', () => {
  it('reports a process without a creation time as unreadable, never as start time "0"', () => {
    const scan = parseWindowsProcessLines(['P\t10\t1\t133000000000000000', 'P\t11\t1\t0', 'U\t12\t1']);
    expect(scan.processes).toEqual([{ pid: 10, ppid: 1, startTime: '133000000000000000' }]);
    expect([...scan.unreadable].sort()).toEqual([11, 12]);
  });

  it('keeps the address and family of every listener', () => {
    expect(
      parseWindowsListenerLines(['L\t127.0.0.1\t5173\t10', 'L\t::1\t5173\t20', 'L\t::\t8080\t10']),
    ).toEqual([
      { address: '127.0.0.1', family: 4, port: 5173, pid: 10 },
      { address: '::1', family: 6, port: 5173, pid: 20 },
      { address: '::', family: 6, port: 8080, pid: 10 },
    ]);
  });

  it('keeps listeners whose owner was not looked up, without a PID', () => {
    expect(parseWindowsListenerLines(['L\t0.0.0.0\t3000\t', 'L\t::\t3000\t', 'L\t::1\tx\t'])).toEqual([
      { address: '0.0.0.0', family: 4, port: 3000, pid: undefined },
      { address: '::', family: 6, port: 3000, pid: undefined },
    ]);
  });

  it('splits a command line on argument boundaries like CommandLineToArgvW', () => {
    expect(
      parseWindowsCommandLine('"C:\\Program Files\\nodejs\\node.exe" C:\\ws\\server.mjs "a b" c\\"d'),
    ).toEqual(['C:\\Program Files\\nodejs\\node.exe', 'C:\\ws\\server.mjs', 'a b', 'c"d']);
    expect(parseWindowsCommandLine('node.exe  "x\\\\" y')).toEqual(['node.exe', 'x\\', 'y']);
  });
});

describe('Linux process table', () => {
  it('separates unreadable identities from processes that exited', async () => {
    const table = new LinuxProcessTable({ procRoot });
    const scan = await table.scan();
    expect(scan.processes).toEqual([{ pid: 100, ppid: 1, pgid: 100, startTime: '5000' }]);
    expect([...scan.unreadable].sort()).toEqual([101, 102]);
    await expect(table.get(101)).rejects.toThrow();
    expect(await table.get(103)).toBeUndefined();
    expect(await table.get(999)).toBeUndefined();
  });

  it('parses listener addresses from /proc/net/tcp and tcp6', () => {
    const v4 = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55555 1',
      '   1: 00000000:1F91 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55556 1',
    ].join('\n');
    expect(parseProcNetTcp(v4)).toEqual([
      { port: 8080, inode: '55555', address: '127.0.0.1', family: 4 },
      { port: 8081, inode: '55556', address: '0.0.0.0', family: 4 },
    ]);
    const v6 = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 66666 1',
      '   1: 00000000000000000000000000000000:1F91 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 66667 1',
    ].join('\n');
    expect(parseProcNetTcp(v6, 6)).toEqual([
      { port: 8080, inode: '66666', address: '::1', family: 6 },
      { port: 8081, inode: '66667', address: '::', family: 6 },
    ]);
  });
});
