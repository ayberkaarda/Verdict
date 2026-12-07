#!/usr/bin/env node
// Packaged smoke test: starts the engine the way the packaged shell does,
// `<bundled-node> <absolute-cli-entry> engine --stdio --data-dir <dir>`, with every directory
// that holds a `node` or `verdict` executable removed from PATH, and checks that it answers
// `engine.ping` and shuts down on `engine.shutdown`.
//
// Usage:
//   node scripts/package/smoke.mjs <install-dir> [--expect-version <x.y.z>]
//     <install-dir> is an installed (NSIS) or extracted (AppImage `squashfs-root`) bundle, or
//     the cargo release directory after `tauri build`; the bundled Node and the engine entry
//     are found inside it.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const TIMEOUT_MS = 60_000;
const windows = process.platform === 'win32';
const nodeName = windows ? 'node.exe' : 'node';

function fail(message) {
  process.stderr.write(`[smoke] error: ${message}\n`);
  process.exit(1);
}

function log(message) {
  process.stderr.write(`[smoke] ${message}\n`);
}

/** Finds the shallowest bundled Node and `engine/dist/main.js` below `dir` (breadth-first). */
function locate(dir) {
  let node;
  let entry;
  let level = [dir];
  for (let depth = 0; depth <= 6 && level.length > 0; depth += 1) {
    const next = [];
    for (const current of level) {
      for (const item of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, item.name);
        if (item.isFile() && item.name === nodeName) node ??= path;
        if (!item.isDirectory()) continue;
        const candidate = join(path, 'dist', 'main.js');
        if (item.name === 'engine' && existsSync(candidate)) entry ??= candidate;
        else if (item.name !== 'node_modules') next.push(path);
      }
    }
    if (node !== undefined && entry !== undefined) break;
    level = next;
  }
  if (node === undefined) fail(`no bundled ${nodeName} below ${dir}`);
  if (entry === undefined) fail(`no engine/dist/main.js below ${dir}`);
  return { node, entry };
}

/** The environment without PATH entries that provide `node` or `verdict`. */
function strippedEnvironment() {
  const env = { ...process.env };
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  for (const name of Object.keys(env)) {
    if (name.toUpperCase() === 'PATH' && name !== key) Reflect.deleteProperty(env, name);
  }
  const names = windows
    ? ['node.exe', 'node.cmd', 'verdict.cmd', 'verdict.exe', 'verdict.ps1', 'verdict']
    : ['node', 'verdict'];
  const kept = (env[key] ?? '')
    .split(delimiter)
    .filter((dir) => dir !== '' && !names.some((name) => existsSync(join(dir, name))));
  env[key] = kept.join(delimiter);
  return env;
}

async function main() {
  const [target, option, expectedVersion, ...rest] = process.argv.slice(2);
  if (
    !target ||
    target.startsWith('--') ||
    (option !== undefined && (option !== '--expect-version' || !expectedVersion)) ||
    rest.length > 0
  ) {
    fail('usage: smoke.mjs <install-dir> [--expect-version <x.y.z>]');
  }
  const { node, entry } = locate(resolve(target));
  if (!isAbsolute(entry)) fail('the entry path is not absolute');
  log(`node:  ${node}`);
  log(`entry: ${entry}`);

  const dataDir = mkdtempSync(join(tmpdir(), 'verdict-smoke-'));
  const child = spawn(node, [entry, 'engine', '--stdio', '--data-dir', dataDir], {
    env: strippedEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const timer = setTimeout(() => {
    child.kill();
    fail(`no answer within ${String(TIMEOUT_MS)} ms; stderr:\n${stderr}`);
  }, TIMEOUT_MS);

  const replies = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id !== undefined) replies.get(message.id)?.(message);
  });
  const call = (id, method, params) =>
    new Promise((resolveReply) => {
      replies.set(id, resolveReply);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const ping = await call(1, 'engine.ping', { message: 'packaged smoke' });
  if (ping.result?.message !== 'packaged smoke') {
    fail(`unexpected ping reply: ${JSON.stringify(ping)}\nstderr:\n${stderr}`);
  }
  if (expectedVersion !== undefined && ping.result.engineVersion !== expectedVersion) {
    child.kill();
    fail(`expected engineVersion ${expectedVersion}, got ${JSON.stringify(ping.result)}`);
  }
  log(`ping answered: ${JSON.stringify(ping.result)}`);
  if (!existsSync(join(dataDir, 'verdict.db'))) fail('the engine did not open its database');

  const exited = new Promise((resolveExit) => child.on('exit', resolveExit));
  const shutdown = await call(2, 'engine.shutdown', {});
  if (shutdown.result?.ok !== true) {
    child.kill();
    fail(`unexpected shutdown reply: ${JSON.stringify(shutdown)}\nstderr:\n${stderr}`);
  }
  child.stdin.end();
  const code = await exited;
  clearTimeout(timer);
  rmSync(dataDir, { recursive: true, force: true });
  if (code !== 0) fail(`the engine exited with ${String(code)}; stderr:\n${stderr}`);
  log('engine shut down cleanly; packaged smoke passed');
}

await main();
