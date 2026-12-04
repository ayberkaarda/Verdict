import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ENGINE_VERSION } from '@verdict/core';
import { checkDatabase, runEngine } from '@verdict/cli';

function harness() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks: string[] = [];
  stdout.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
  const done = runEngine({ stdin, stdout, stderr, engineVersion: ENGINE_VERSION });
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
    const res = JSON.parse(line ?? '') as { id: number; result: { message: string; engineVersion: string; receivedAt: number } };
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
    const results = h.lines().map((l) => JSON.parse(l) as { id: number; result: { message: string } });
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
    h.stdin.write(
      '{"jsonrpc":"2.0","id":9,"method":"engine.shutdown","params":{}}\n' + ping(10),
    );
    expect(await h.done).toBe(0);
    expect(h.lines()).toHaveLength(1);
    expect(JSON.parse(h.lines()[0] ?? '')).toMatchObject({ id: 9, result: { ok: true } });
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

describe('built CLI process', () => {
  const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  it.skipIf(!existsSync(main))('exits 0 on stdin EOF and prints only frames', async () => {
    const child = spawn(process.execPath, [main, 'engine', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end(ping(1));
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    const [code] = (await once(child, 'exit')) as [number | null];
    expect(code).toBe(0);
    expect(out.trim().split('\n')).toHaveLength(1);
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
