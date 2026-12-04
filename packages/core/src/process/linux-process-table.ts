// Linux process table: `/proc/<pid>/stat` for parent, process group and start time, and
// `/proc/net/tcp{,6}` plus `/proc/<pid>/fd` for listening sockets (SPEC §4.5).

import { readdir, readFile, readlink } from 'node:fs/promises';
import type { ListenerInfo, ProcessInfo, ProcessTable } from './types.js';

/**
 * Parses `/proc/<pid>/stat`. The command name may contain spaces and `)`, so split after the last
 * `)`. Returns `null` for a zombie (or dead) process: it has exited and only awaits reaping.
 */
export function parseProcStat(pid: number, text: string): ProcessInfo | null | undefined {
  const close = text.lastIndexOf(')');
  if (close < 0) return undefined;
  const fields = text.slice(close + 2).trim().split(/\s+/);
  if (fields[0] === 'Z' || fields[0] === 'X') return null;
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const startTime = fields[19];
  if (!Number.isInteger(ppid) || !Number.isInteger(pgid) || startTime === undefined) return undefined;
  if (!/^\d+$/.test(startTime)) return undefined;
  return { pid, ppid, pgid, startTime };
}

/** Parses `/proc/net/tcp` or `tcp6` into listening ports and socket inodes. */
export function parseProcNetTcp(text: string): { port: number; inode: string }[] {
  const result: { port: number; inode: string }[] = [];
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || fields[3] !== '0A') continue;
    const local = fields[1] ?? '';
    const port = Number.parseInt(local.slice(local.lastIndexOf(':') + 1), 16);
    const inode = fields[9];
    if (Number.isInteger(port) && inode !== undefined) result.push({ port, inode });
  }
  return result;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ESRCH')
  );
}

export class LinuxProcessTable implements ProcessTable {
  async snapshot(): Promise<ProcessInfo[]> {
    const names = await readdir('/proc');
    const pids = names.filter((name) => /^\d+$/.test(name)).map(Number);
    const infos = await Promise.all(
      pids.map(async (pid) => {
        try {
          return parseProcStat(pid, await readFile(`/proc/${String(pid)}/stat`, 'utf8'));
        } catch {
          return undefined;
        }
      }),
    );
    return infos.filter((info): info is ProcessInfo => info !== undefined && info !== null);
  }

  async get(pid: number): Promise<ProcessInfo | undefined> {
    let text: string;
    try {
      text = await readFile(`/proc/${String(pid)}/stat`, 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    const info = parseProcStat(pid, text);
    if (info === null) return undefined;
    if (info === undefined) throw new Error(`unreadable /proc/${String(pid)}/stat`);
    return info;
  }

  async listeners(pids?: ReadonlySet<number>): Promise<ListenerInfo[]> {
    const sockets: { port: number; inode: string }[] = [];
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      try {
        sockets.push(...parseProcNetTcp(await readFile(file, 'utf8')));
      } catch {
        // tcp6 is absent when IPv6 is disabled.
      }
    }
    const candidates =
      pids === undefined
        ? (await readdir('/proc')).filter((name) => /^\d+$/.test(name)).map(Number)
        : [...pids];
    const owners = new Map<string, number>();
    await Promise.all(
      candidates.map(async (pid) => {
        let fds: string[];
        try {
          fds = await readdir(`/proc/${String(pid)}/fd`);
        } catch {
          return;
        }
        await Promise.all(
          fds.map(async (fd) => {
            try {
              const target = await readlink(`/proc/${String(pid)}/fd/${fd}`);
              const match = /^socket:\[(\d+)\]$/.exec(target);
              if (match?.[1] !== undefined) owners.set(match[1], pid);
            } catch {
              // The descriptor closed while reading.
            }
          }),
        );
      }),
    );
    const seen = new Set<string>();
    const result: ListenerInfo[] = [];
    for (const socket of sockets) {
      const pid = owners.get(socket.inode);
      const key = `${String(socket.port)}:${String(pid)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ port: socket.port, pid });
    }
    return result;
  }

  async commandLine(pid: number): Promise<string | undefined> {
    try {
      const raw = await readFile(`/proc/${String(pid)}/cmdline`, 'utf8');
      const line = raw.split('\0').filter((part) => part.length > 0).join(' ');
      return line.length > 0 ? line : undefined;
    } catch {
      return undefined;
    }
  }

  dispose(): Promise<void> {
    return Promise.resolve();
  }
}
