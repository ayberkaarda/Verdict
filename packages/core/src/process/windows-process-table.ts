// Windows process table (SPEC §4.5, ADR-0004): one long-lived, hidden PowerShell process answers
// CIM queries (`Win32_Process` parent links and creation dates) and listener queries, so sampling
// every 500 ms does not spawn a process per sample.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Socket } from 'node:net';
import path from 'node:path';
import { windowsSystemRoot } from '../policy/command-line.js';
import type { ListenerInfo, ProcessInfo, ProcessTable } from './types.js';

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$T = [char]9
$N = [char]10
function Write-Proc($p) {
  $created = 0
  if ($p.CreationDate) { $created = $p.CreationDate.ToFileTimeUtc() }
  [Console]::Out.Write('P' + $T + $p.ProcessId + $T + $p.ParentProcessId + $T + $created + $N)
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
          foreach ($c in (Get-NetTCPConnection -State Listen)) { [Console]::Out.Write('L' + $T + $c.LocalPort + $T + $c.OwningProcess + $N) }
        } catch {
          $netstat = Join-Path $env:SystemRoot 'System32\NETSTAT.EXE'
          foreach ($l in ((& $netstat -ano -p TCP) + (& $netstat -ano -p TCPv6))) {
            if ($l -match '^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)') { [Console]::Out.Write('L' + $T + $Matches[1] + $T + $Matches[2] + $N) }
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

function parseProcLines(lines: readonly string[]): ProcessInfo[] {
  const result: ProcessInfo[] = [];
  for (const line of lines) {
    const [tag, pid, ppid, start] = line.split('\t');
    if (tag !== 'P' || pid === undefined || ppid === undefined || start === undefined) continue;
    if (!/^\d+$/.test(pid) || !/^\d+$/.test(ppid) || !/^\d+$/.test(start)) continue;
    result.push({ pid: Number(pid), ppid: Number(ppid), startTime: start });
  }
  return result;
}

function assertPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) throw new RangeError('invalid PID');
}

export class WindowsProcessTable implements ProcessTable {
  private readonly session = new PowerShellSession();

  async snapshot(): Promise<ProcessInfo[]> {
    return parseProcLines(await this.session.request('snapshot'));
  }

  async get(pid: number): Promise<ProcessInfo | undefined> {
    assertPid(pid);
    const found = parseProcLines(await this.session.request(`get ${String(pid)}`));
    return found.find((info) => info.pid === pid);
  }

  async listeners(): Promise<ListenerInfo[]> {
    const lines = await this.session.request('listeners');
    const seen = new Set<string>();
    const result: ListenerInfo[] = [];
    for (const line of lines) {
      const [tag, port, pid] = line.split('\t');
      if (tag !== 'L' || port === undefined || pid === undefined) continue;
      const key = `${port}:${pid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ port: Number(port), pid: Number(pid) });
    }
    return result;
  }

  async commandLine(pid: number): Promise<string | undefined> {
    assertPid(pid);
    const lines = await this.session.request(`cmdline ${String(pid)}`);
    const line = lines.find((entry) => entry.startsWith('C\t'));
    return line === undefined ? undefined : Buffer.from(line.slice(2), 'base64').toString('utf8');
  }

  dispose(): Promise<void> {
    this.session.dispose();
    return Promise.resolve();
  }
}
