// Windows process table (SPEC §4.5, ADR-0004): one long-lived, hidden PowerShell process answers
// CIM queries (`Win32_Process` parent links and creation dates) and listener queries, so sampling
// every 500 ms does not spawn a process per sample.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Socket } from 'node:net';
import path from 'node:path';
import { windowsSystemRoot } from '../policy/command-line.js';
import type { ListenerInfo, ProcessInfo, ProcessScan, ProcessTable } from './types.js';

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$T = [char]9
$N = [char]10
function Write-Proc($p) {
  if ($p.CreationDate) {
    [Console]::Out.Write('P' + $T + $p.ProcessId + $T + $p.ParentProcessId + $T + $p.CreationDate.ToFileTimeUtc() + $N)
  } else {
    [Console]::Out.Write('U' + $T + $p.ProcessId + $T + $p.ParentProcessId + $N)
  }
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $parts = $line.Split(' ')
    switch ($parts[0]) {
      'snapshot' {
        foreach ($p in (Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate)) { Write-Proc $p }
      }
      'get' {
        $id = [int]$parts[1]
        foreach ($p in (Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$id" -Property ProcessId,ParentProcessId,CreationDate)) { Write-Proc $p }
      }
      'cmdline' {
        $id = [int]$parts[1]
        foreach ($p in (Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$id" -Property CommandLine)) {
          if ($p.CommandLine) { [Console]::Out.Write('C' + $T + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p.CommandLine)) + $N) }
        }
      }
      'listeners' {
        try {
          foreach ($c in (Get-NetTCPConnection -State Listen)) { [Console]::Out.Write('L' + $T + $c.LocalAddress + $T + $c.LocalPort + $T + $c.OwningProcess + $N) }
        } catch {
          $netstat = Join-Path $env:SystemRoot 'System32\NETSTAT.EXE'
          foreach ($l in ((& $netstat -ano -p TCP) + (& $netstat -ano -p TCPv6))) {
            if ($l -match '^\s*TCP\s+\[?([^\s\]]+?)\]?:(\d+)\s+\S+\s+LISTENING\s+(\d+)') { [Console]::Out.Write('L' + $T + $Matches[1] + $T + $Matches[2] + $T + $Matches[3] + $N) }
          }
        }
      }
      default { throw 'unknown request' }
    }
  } catch {
    [Console]::Out.Write('E' + $T + ($_.Exception.Message -replace '\s+', ' ') + $N)
  }
  [Console]::Out.Write('END' + $N)
  [Console]::Out.Flush()
}
`;

const REQUEST_TIMEOUT_MS = 20_000;

interface Pending {
  readonly lines: string[];
  readonly resolve: (lines: string[]) => void;
  readonly reject: (error: Error) => void;
}

export function powershellExe(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(windowsSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** A hidden PowerShell process answering one request at a time. */
class PowerShellSession {
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = '';
  private pending: Pending | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private active = 0;

  request(command: string): Promise<string[]> {
    const run = this.queue.then(() => this.send(command));
    this.queue = run.catch(() => undefined);
    return run;
  }

  dispose(): void {
    const child = this.child;
    this.child = undefined;
    if (child?.exitCode === null) {
      child.stdin.end();
      child.kill();
    }
  }

  private start(): ChildProcessWithoutNullStreams {
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
    const child = spawn(
      powershellExe(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false },
    );
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.onData(chunk);
    });
    // PowerShell writes progress records (CLIXML) to stderr; they carry no answers.
    child.stderr.resume();
    child.on('error', (error) => {
      this.fail(child, error);
    });
    child.on('exit', () => {
      this.fail(child, new Error('process query helper exited'));
    });
    this.child = child;
    this.buffer = '';
    return child;
  }

  private fail(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child === child) this.child = undefined;
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      const pending = this.pending;
      if (pending !== undefined) {
        if (line === 'END') {
          this.pending = undefined;
          pending.resolve(pending.lines);
        } else if (line.length > 0) {
          pending.lines.push(line);
        }
      }
      newline = this.buffer.indexOf('\n');
    }
  }

  private send(command: string): Promise<string[]> {
    const child = this.child ?? this.start();
    this.hold(child, true);
    return new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        this.dispose();
        reject(new Error(`process query "${command.split(' ')[0] ?? ''}" timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending = {
        lines: [],
        resolve: (lines) => {
          clearTimeout(timer);
          this.hold(child, false);
          const error = lines.find((line) => line.startsWith('E\t'));
          if (error !== undefined) reject(new Error(`process query failed: ${error.slice(2)}`));
          else resolve(lines);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.hold(child, false);
          reject(error);
        },
      };
      child.stdin.write(`${command}\n`);
    });
  }

  /** Keeps the event loop alive only while a request is in flight. */
  private hold(child: ChildProcessWithoutNullStreams, active: boolean): void {
    this.active += active ? 1 : -1;
    const pipes = [child.stdin, child.stdout, child.stderr].filter(
      (pipe): pipe is Socket => pipe instanceof Socket,
    );
    if (this.active > 0) {
      child.ref();
      for (const pipe of pipes) pipe.ref();
    } else {
      child.unref();
      for (const pipe of pipes) pipe.unref();
    }
  }
}


const DIGITS = /^\d+$/;

/**
 * Parses `P` (identity read) and `U` (identity unreadable) lines. A start time of `0` is not an
 * identity: two unreadable incarnations of one PID would compare equal.
 */
export function parseWindowsProcessLines(lines: readonly string[]): ProcessScan {
  const processes: ProcessInfo[] = [];
  const unreadable = new Set<number>();
  for (const line of lines) {
    const [tag, pid, ppid, start] = line.split('\t');
    if (pid === undefined || !DIGITS.test(pid)) continue;
    if (tag === 'U') {
      unreadable.add(Number(pid));
      continue;
    }
    if (tag !== 'P') continue;
    if (ppid === undefined || start === undefined || !DIGITS.test(ppid) || !DIGITS.test(start)) {
      unreadable.add(Number(pid));
      continue;
    }
    if (BigInt(start) === 0n) {
      unreadable.add(Number(pid));
      continue;
    }
    processes.push({ pid: Number(pid), ppid: Number(ppid), startTime: start });
  }
  return { processes, unreadable };
}

/** Parses `L <address> <port> <pid>` lines; the address keeps listeners of each family apart. */
export function parseWindowsListenerLines(lines: readonly string[]): ListenerInfo[] {
  const seen = new Set<string>();
  const result: ListenerInfo[] = [];
  for (const line of lines) {
    const [tag, rawAddress, port, pid] = line.split('\t');
    if (tag !== 'L' || rawAddress === undefined || port === undefined || pid === undefined) continue;
    if (!DIGITS.test(port) || !DIGITS.test(pid)) continue;
    const address = rawAddress.replace(/^\[(.*)\]$/, '$1');
    const key = `${address}|${port}|${pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ address, family: address.includes(':') ? 6 : 4, port: Number(port), pid: Number(pid) });
  }
  return result;
}

/**
 * Splits a Windows command line the way `CommandLineToArgvW` and the C runtime do: the program name
 * ends at the next quote or whitespace; later arguments honour `\"`, backslash pairs before a quote and `""`.
 */
export function parseWindowsCommandLine(line: string): string[] {
  const args: string[] = [];
  let index = 0;
  const isSpace = (char: string | undefined): boolean => char === ' ' || char === '\t';

  // Program name: no escapes at all.
  let program = '';
  if (line.startsWith('"')) {
    const close = line.indexOf('"', 1);
    program = close < 0 ? line.slice(1) : line.slice(1, close);
    index = close < 0 ? line.length : close + 1;
  } else {
    while (index < line.length && !isSpace(line[index])) {
      program += line.charAt(index);
      index += 1;
    }
  }
  args.push(program);

  for (;;) {
    while (isSpace(line[index])) index += 1;
    if (index >= line.length) break;
    let current = '';
    let quoted = false;
    while (index < line.length) {
      const char = line.charAt(index);
      if (!quoted && isSpace(char)) break;
      if (char === '\\') {
        let slashes = 0;
        while (line[index] === '\\') {
          slashes += 1;
          index += 1;
        }
        if (line[index] === '"') {
          current += '\\'.repeat(Math.floor(slashes / 2));
          if (slashes % 2 === 1) {
            current += '"';
            index += 1;
          }
        } else {
          current += '\\'.repeat(slashes);
        }
        continue;
      }
      if (char === '"') {
        if (quoted && line[index + 1] === '"') {
          current += '"';
          index += 2;
          continue;
        }
        quoted = !quoted;
        index += 1;
        continue;
      }
      current += char;
      index += 1;
    }
    args.push(current);
  }
  return args;
}

function assertPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) throw new RangeError('invalid PID');
}

export class WindowsProcessTable implements ProcessTable {
  private readonly session = new PowerShellSession();

  async snapshot(): Promise<ProcessInfo[]> {
    return [...(await this.scan()).processes];
  }

  async scan(): Promise<ProcessScan> {
    return parseWindowsProcessLines(await this.session.request('snapshot'));
  }

  async get(pid: number): Promise<ProcessInfo | undefined> {
    assertPid(pid);
    const scan = parseWindowsProcessLines(await this.session.request(`get ${String(pid)}`));
    if (scan.unreadable.has(pid)) throw new Error(`identity of process ${String(pid)} is unreadable`);
    return scan.processes.find((info) => info.pid === pid);
  }

  async listeners(): Promise<ListenerInfo[]> {
    return parseWindowsListenerLines(await this.session.request('listeners'));
  }

  async commandLine(pid: number): Promise<string | undefined> {
    assertPid(pid);
    const lines = await this.session.request(`cmdline ${String(pid)}`);
    const line = lines.find((entry) => entry.startsWith('C\t'));
    return line === undefined ? undefined : Buffer.from(line.slice(2), 'base64').toString('utf8');
  }

  async commandArgs(pid: number): Promise<string[] | undefined> {
    const line = await this.commandLine(pid);
    return line === undefined ? undefined : parseWindowsCommandLine(line);
  }

  dispose(): Promise<void> {
    this.session.dispose();
    return Promise.resolve();
  }
}
