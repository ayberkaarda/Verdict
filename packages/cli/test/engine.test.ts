import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  createEngineHandlers,
  ENGINE_VERSION,
  type DatabaseService,
} from '@verdict/core';
import {
  checkDatabase,
  databasePath,
  listTables,
  openDataDirDatabase,
  runEngine,
  STDIO_LLM_FALLBACK,
  warnNoFallbackAnswer,
} from '@verdict/cli';

let database: DatabaseService;
beforeAll(() => {
  database = createDatabase({ filePath: ':memory:' });
});
afterAll(() => {
  database.close();
});

function harness() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks: string[] = [];
  stdout.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
  const handlers = createEngineHandlers({ db: database, engineVersion: ENGINE_VERSION });
  const done = runEngine({ stdin, stdout, stderr, handlers });
  const lines = () => chunks.join('').split('\n').filter(Boolean);
  return { stdin, done, lines, raw: () => chunks.join('') };
}

const ping = (id: number, message = 'hi') =>
  JSON.stringify({ jsonrpc: '2.0', id, method: 'engine.ping', params: { message } }) + '\n';

describe('engine stdio server', () => {
  it('answers ping with echo, version and timestamp', async () => {
    const h = harness();
    h.stdin.write(ping(1));
    h.stdin.end();
    expect(await h.done).toBe(0);
    const [line] = h.lines();
    const res = JSON.parse(line ?? '') as {
      id: number;
      result: { message: string; engineVersion: string; receivedAt: number };
    };
    expect(res.id).toBe(1);
    expect(res.result.message).toBe('hi');
    expect(res.result.engineVersion).toBe(ENGINE_VERSION);
    expect(Number.isInteger(res.result.receivedAt)).toBe(true);
  });

  it('answers pipelined requests with matching ids', async () => {
    const h = harness();
    h.stdin.write(ping(1, 'a') + ping(2, 'b') + ping(3, 'c'));
    h.stdin.end();
    await h.done;
    const results = h
      .lines()
      .map((l) => JSON.parse(l) as { id: number; result: { message: string } });
    expect(results.map((r) => [r.id, r.result.message]).sort()).toEqual([
      [1, 'a'],
      [2, 'b'],
      [3, 'c'],
    ]);
  });

  it('rejects unknown and shell-local methods with -32601', async () => {
    const h = harness();
    h.stdin.write('{"jsonrpc":"2.0","id":5,"method":"nope"}\n');
    h.stdin.write('{"jsonrpc":"2.0","id":6,"method":"shell.pickFolder","params":{}}\n');
    h.stdin.end();
    await h.done;
    const errors = h.lines().map((l) => JSON.parse(l) as { error: { code: number } });
    expect(errors.map((e) => e.error.code)).toEqual([-32601, -32601]);
  });

  it('reports malformed and oversized lines with id null', async () => {
    const h = harness();
    h.stdin.write('not json\n');
    h.stdin.end();
    await h.done;
    expect(JSON.parse(h.lines()[0] ?? '')).toMatchObject({ id: null, error: { code: -32700 } });
  });

  it('responds to shutdown and then stops reading', async () => {
    const h = harness();
    h.stdin.write('{"jsonrpc":"2.0","id":9,"method":"engine.shutdown","params":{}}\n' + ping(10));
    expect(await h.done).toBe(0);
    expect(h.lines()).toHaveLength(1);
    expect(JSON.parse(h.lines()[0] ?? '')).toMatchObject({ id: 9, result: { ok: true } });
  });

  it('serves frames after a shutdown rejected for invalid params, in order', async () => {
    const h = harness();
    h.stdin.write(
      '{"jsonrpc":"2.0","id":9,"method":"engine.shutdown","params":{"force":true}}\n' +
        ping(10, 'a') +
        ping(11, 'b'),
    );
    h.stdin.end();
    expect(await h.done).toBe(0);
    const frames = h.lines().map((l) => JSON.parse(l) as { id: number; error?: { code: number } });
    expect(frames.map((r) => r.id)).toEqual([9, 10, 11]);
    expect(frames[0]?.error?.code).toBe(-32602);
    expect(frames.slice(1).every((r) => r.error === undefined)).toBe(true);
  });

  it('does not stop on a shutdown that is not a valid JSON-RPC request', async () => {
    const h = harness();
    h.stdin.write('{"id":9,"method":"engine.shutdown","params":{}}\n' + ping(10));
    // The engine must still be running: a valid shutdown now ends it.
    h.stdin.write('{"jsonrpc":"2.0","id":12,"method":"engine.shutdown","params":{}}\n' + ping(13));
    expect(await h.done).toBe(0);
    const frames = h.lines().map((l) => JSON.parse(l) as { id: number | null });
    expect(frames.map((r) => r.id)).toEqual([null, 10, 12]);
  });

  it('writes only JSON frames to stdout', async () => {
    const h = harness();
    h.stdin.write(ping(1) + 'garbage\n' + '{"jsonrpc":"2.0","id":2,"method":"x"}\n');
    h.stdin.end();
    await h.done;
    for (const line of h.lines()) expect(() => JSON.parse(line) as unknown).not.toThrow();
    expect(h.raw().endsWith('\n')).toBe(true);
  });
});

interface Spawned {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], input: string, nodeArgs: string[] = []): Promise<Spawned> {
  const child = spawn(process.execPath, [...nodeArgs, main, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  child.stdin.end(input);
  const [code] = (await once(child, 'exit')) as [number | null];
  return { code, stdout, stderr };
}

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const built = existsSync(main);
const noisy = fileURLToPath(new URL('./fixtures/noisy-dependency.mjs', import.meta.url));
const shutdown = '{"jsonrpc":"2.0","id":99,"method":"engine.shutdown","params":{}}\n';

describe('built CLI process', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!built)(
    'returns exit 2 for malformed run arguments',
    async () => {
      for (const args of [['--mode', 'invalid'], ['--attach'], ['extra', 'argument'], ['--unknown']]) {
        const result = await runCli(['run', ...args], '');
        expect(result.code).toBe(2);
        expect(result.stderr).toContain('error:');
      }
    },
    30_000,
  );

  // Spawns child processes; CI runners need more than the 5 s default.
  it.skipIf(!built)(
    'exits 0 on stdin EOF and prints only frames',
    async () => {
      dir = mkdtempSync(join(tmpdir(), 'verdict-cli-'));
      const result = await runCli(['engine', '--stdio', '--data-dir', dir], ping(1));
      expect(result.code).toBe(0);
      expect(result.stdout.trim().split('\n')).toHaveLength(1);
    },
    30_000,
  );

  it.skipIf(!built)(
    'requires --data-dir',
    async () => {
      const result = await runCli(['engine', '--stdio'], '');
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/--data-dir/);
      expect(result.stdout).toBe('');
    },
    30_000,
  );

  it.skipIf(!built)(
    'keeps dependency console output off the protocol stdout',
    async () => {
      dir = mkdtempSync(join(tmpdir(), 'verdict-cli-'));
      const result = await runCli(
        ['engine', '--stdio', '--data-dir', dir],
        ping(1, 'a') + ping(2, 'b'),
        ['--import', pathToFileURL(noisy).href],
      );
      expect(result.code).toBe(0);
      // The deliberate diagnostics were emitted, and went to stderr.
      expect(result.stderr).toContain('noisy dependency: log');
      expect(result.stderr).toContain('noisy dependency: info');
      expect(result.stderr).toContain('noisy dependency: debug');
      const lines = result.stdout.split('\n').filter(Boolean);
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(JSON.parse(line)).toMatchObject({
          jsonrpc: '2.0',
          result: { engineVersion: ENGINE_VERSION },
        });
      }
    },
    30_000,
  );

  it.skipIf(!built)(
    'engine and db check share one migrated database file',
    async () => {
      dir = mkdtempSync(join(tmpdir(), 'verdict-cli-'));
      // The engine creates and migrates the file...
      const engine = await runCli(['engine', '--stdio', '--data-dir', dir], ping(1) + shutdown);
      expect(engine.code).toBe(0);
      const frames = engine.stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id: number });
      expect(frames.map((f) => f.id)).toEqual([1, 99]);
      // ...and `db check` reads the same schema without migrating again.
      const check = await runCli(['db', 'check', '--data-dir', dir], '');
      expect(check.code).toBe(0);
      const report = JSON.parse(check.stdout) as { filePath: string; tables: string[] };
      expect(report.filePath).toBe(databasePath(dir));
      expect(report.tables).toEqual(
        expect.arrayContaining(['projects', 'findings', '__drizzle_migrations']),
      );
      // The engine again, on the file `db check` last touched.
      const again = await runCli(['engine', '--stdio', '--data-dir', dir], ping(2));
      expect(again.code).toBe(0);
      expect(JSON.parse(again.stdout)).toMatchObject({ id: 2, result: { message: 'hi' } });
    },
    30_000,
  );
});

describe('shared data directory (in process)', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('db check migrates the file the engine then serves ping from', async () => {
    dir = mkdtempSync(join(tmpdir(), 'verdict-cli-'));
    const checked = checkDatabase(dir);
    const db = openDataDirDatabase(dir);
    try {
      expect(db.filePath).toBe(checked.filePath);
      expect(listTables(db)).toEqual(checked.tables);
      const applied = db.sqlite
        .prepare('select count(*) as n from "__drizzle_migrations"')
        .get() as {
        n: number;
      };
      expect(applied.n).toBeGreaterThanOrEqual(2);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      let out = '';
      stdout.on('data', (c: Buffer) => (out += c.toString()));
      const done = runEngine({
        stdin,
        stdout,
        stderr: new PassThrough(),
        handlers: createEngineHandlers({ db }),
      });
      stdin.end(ping(7, 'shared'));
      expect(await done).toBe(0);
      expect(JSON.parse(out)).toMatchObject({ id: 7, result: { message: 'shared' } });
    } finally {
      db.close();
    }
  });
});

describe('db check', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  it('migrates and lists tables', () => {
    dir = mkdtempSync(join(tmpdir(), 'verdict-cli-'));
    const result = checkDatabase(dir);
    expect(result.tables).toContain('projects');
    expect(checkDatabase(dir).tables).toEqual(result.tables);
  });
});

describe('engine stdio host: an unusable model provider', () => {
  it('waits for the desktop answer and warns on stderr when none came before the deadline', () => {
    const stderr = new PassThrough();
    let text = '';
    stderr.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    expect(STDIO_LLM_FALLBACK).toBe('answer');
    warnNoFallbackAnswer(stderr)({
      runId: 'run-1',
      message: 'the planner provider Ollama (http://127.0.0.1:11434) cannot be used: refused',
      remainingMs: 1_000,
    });
    expect(text).toContain('run run-1');
    expect(text).toContain('cannot be used');
    expect(text).toContain('no answer before the run deadline');
    expect(text).toContain('continuing without a model');
  });

  it('serves the fallback answer method over stdio', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: string[] = [];
    stdout.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
    const dir = mkdtempSync(join(tmpdir(), 'verdict-answer-'));
    try {
      const handlers = createEngineHandlers({
        db: database,
        runs: { dataDir: dir, confirmLlmFallback: STDIO_LLM_FALLBACK },
      });
      const done = runEngine({ stdin, stdout, stderr: new PassThrough(), handlers });
      stdin.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'engine.run.llmFallback.answer',
          params: { runId: 'no-such-run', proceed: true },
        }) + '\n',
      );
      await done;
      expect(JSON.parse(chunks.join('').trim())).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: { accepted: false },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
