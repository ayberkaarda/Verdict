// Linux process table: `/proc/<pid>/stat` for parent, process group and start time, and
// `/proc/net/tcp{,6}` plus `/proc/<pid>/fd` for listening sockets (SPEC §4.5).

import { readdir, readFile, readlink } from 'node:fs/promises';
import type { ListenerInfo, ProcessInfo, ProcessScan, ProcessTable } from './types.js';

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

/** The bytes of a `/proc/net/tcp*` address: 32-bit words in host (little-endian) order. */
function addressBytes(hex: string): number[] {
  const bytes: number[] = [];
  for (let offset = 0; offset + 8 <= hex.length; offset += 8) {
    const word = Number.parseInt(hex.slice(offset, offset + 8), 16);
    bytes.push(word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, word >>> 24);
  }
  return bytes;
}

function formatIpv6(bytes: readonly number[]): string {
  if (bytes.every((byte) => byte === 0)) return '::';
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return '::1';
  const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped) return `::ffff:${bytes.slice(12).join('.')}`;
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) {
    groups.push((((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0)).toString(16));
  }
  return groups.join(':');
}

/** Decodes a `/proc/net/tcp*` local address (`0100007F` is 127.0.0.1). */
export function parseProcAddress(hex: string): { address: string; family: 4 | 6 } | undefined {
  if (!/^[0-9A-Fa-f]+$/.test(hex)) return undefined;
  if (hex.length === 8) return { address: addressBytes(hex).join('.'), family: 4 };
  if (hex.length === 32) return { address: formatIpv6(addressBytes(hex)), family: 6 };
  return undefined;
}

export interface ProcSocket {
  readonly port: number;
  readonly inode: string;
  readonly address: string;
  readonly family: 4 | 6;
}

/** Parses `/proc/net/tcp` or `tcp6` into listening sockets with their local address. */
export function parseProcNetTcp(text: string, family?: 4 | 6): ProcSocket[] {
  const result: ProcSocket[] = [];
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10 || fields[3] !== '0A') continue;
    const local = fields[1] ?? '';
    const separator = local.lastIndexOf(':');
    const port = Number.parseInt(local.slice(separator + 1), 16);
    const decoded = parseProcAddress(local.slice(0, separator));
    const inode = fields[9];
    if (!Number.isInteger(port) || inode === undefined || decoded === undefined) continue;
    if (family !== undefined && decoded.family !== family) continue;
    result.push({ port, inode, address: decoded.address, family: decoded.family });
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

export interface LinuxProcessTableOptions {
  /** Mount point of procfs. Default `/proc`; tests point it at a prepared directory. */
  readonly procRoot?: string;
}

export class LinuxProcessTable implements ProcessTable {
  private readonly proc: string;

  constructor(options: LinuxProcessTableOptions = {}) {
    this.proc = options.procRoot ?? '/proc';
  }

  async snapshot(): Promise<ProcessInfo[]> {
    return [...(await this.scan()).processes];
  }

  /** A process that vanished while reading has exited; any other failure leaves it unreadable. */
  async scan(): Promise<ProcessScan> {
    const pids = await this.pids();
    const processes: ProcessInfo[] = [];
    const unreadable = new Set<number>();
    await Promise.all(
      pids.map(async (pid) => {
        let text: string;
        try {
          text = await readFile(this.file(pid, 'stat'), 'utf8');
        } catch (error) {
          if (!isMissing(error)) unreadable.add(pid);
          return;
        }
        const info = parseProcStat(pid, text);
        if (info === undefined) unreadable.add(pid);
        else if (info !== null) processes.push(info);
      }),
    );
    processes.sort((a, b) => a.pid - b.pid);
    return { processes, unreadable };
  }

  async get(pid: number): Promise<ProcessInfo | undefined> {
    let text: string;
    try {
      text = await readFile(this.file(pid, 'stat'), 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    const info = parseProcStat(pid, text);
    if (info === null) return undefined;
    if (info === undefined) throw new Error(`unreadable ${this.file(pid, 'stat')}`);
    return info;
  }

  async listeners(pids?: ReadonlySet<number>): Promise<ListenerInfo[]> {
    const sockets: ProcSocket[] = [];
    for (const name of ['tcp', 'tcp6']) {
      try {
        sockets.push(...parseProcNetTcp(await readFile(`${this.proc}/net/${name}`, 'utf8')));
      } catch {
        // tcp6 is absent when IPv6 is disabled.
      }
    }
    const candidates = pids === undefined ? await this.pids() : [...pids];
    const owners = new Map<string, number>();
    await Promise.all(
      candidates.map(async (pid) => {
        let fds: string[];
        try {
          fds = await readdir(this.file(pid, 'fd'));
        } catch {
          return;
        }
        await Promise.all(
          fds.map(async (fd) => {
            try {
              const target = await readlink(`${this.file(pid, 'fd')}/${fd}`);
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
      const key = `${socket.address}|${String(socket.port)}|${String(pid)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ port: socket.port, pid, address: socket.address, family: socket.family });
    }
    return result;
  }

  async commandLine(pid: number): Promise<string | undefined> {
    const args = await this.commandArgs(pid);
    const line = args?.filter((part) => part.length > 0).join(' ');
    return line === undefined || line.length === 0 ? undefined : line;
  }

  /** `/proc/<pid>/cmdline` split on its NUL separators, so argument boundaries survive. */
  async commandArgs(pid: number): Promise<string[] | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.file(pid, 'cmdline'), 'utf8');
    } catch {
      return undefined;
    }
    if (raw.length === 0) return undefined;
    const args = raw.split('\0');
    if (args.at(-1) === '') args.pop();
    return args;
  }

  dispose(): Promise<void> {
    return Promise.resolve();
  }

  private async pids(): Promise<number[]> {
    const names = await readdir(this.proc);
    return names.filter((name) => /^\d+$/.test(name)).map(Number);
  }

  private file(pid: number, name: string): string {
    return `${this.proc}/${String(pid)}/${name}`;
  }
}
