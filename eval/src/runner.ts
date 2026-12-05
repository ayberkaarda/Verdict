import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunEventSchema, type RunEvent, type RunSummary } from '@verdict/shared';

export interface CliRun {
  readonly events: RunEvent[];
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stderrTail: readonly string[];
  readonly wallMs: number;
}

const RUN_TIMEOUT_MS = 8 * 60_000;

export interface RunOptions {
  /** Keeps state between runs: the folder is used as is and never deleted here. */
  readonly dataDir?: string;
  /** Extra environment for the CLI, inherited by the fixture's services. */
  readonly env?: Readonly<Record<string, string>>;
  /** Extra CLI arguments (for example `--planner`). */
  readonly args?: readonly string[];
  /**
   * The complete CLI argument list after the entry point (for example `run --attach <url>`); the
   * data directory is still appended. Replaces the default `run <fixture> ...` arguments.
   */
  readonly argv?: readonly string[];
}

/** Runs the built CLI against a fixture and collects its NDJSON event stream. */
export async function runCli(
  root: string,
  fixtureDir: string,
  options: RunOptions = {},
): Promise<CliRun> {
  const ownDataDir = options.dataDir === undefined;
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), 'verdict-eval-')));
  const started = Date.now();
  const events: RunEvent[] = [];
  const stderrLines: string[] = [];
  try {
    const child = spawn(
      process.execPath,
      [
        join(root, 'packages', 'cli', 'dist', 'main.js'),
        ...(options.argv ?? [
          'run',
          fixtureDir,
          '--mode',
          'quick',
          '--json',
          '--trust-workspace',
          '--yes',
          ...(options.args ?? []),
        ]),
        '--data-dir',
        dataDir,
      ],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...options.env },
      },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, RUN_TIMEOUT_MS);

    let pending = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      pending += chunk;
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const text = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
        if (text === '') continue;
        try {
          const parsed = RunEventSchema.safeParse(JSON.parse(text));
          if (parsed.success) events.push(parsed.data);
          else stderrLines.push(`unparsed event: ${text.slice(0, 200)}`);
        } catch {
          stderrLines.push(`non-JSON stdout: ${text.slice(0, 200)}`);
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrLines.push(...chunk.split('\n').filter((line) => line.trim() !== ''));
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('error', (error) => {
        stderrLines.push(`spawn failed: ${error.message}`);
        resolve(null);
      });
      child.on('close', (code) => {
        resolve(code);
      });
    });
    clearTimeout(timer);
    return {
      events,
      exitCode,
      timedOut,
      stderrTail: stderrLines.slice(-20),
      wallMs: Date.now() - started,
    };
  } finally {
    if (ownDataDir) {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(
        () => undefined,
      );
    }
  }
}

export function finishedSummary(events: readonly RunEvent[]): RunSummary | null {
  for (const event of events) if (event.type === 'run_finished') return event.summary;
  return null;
}
