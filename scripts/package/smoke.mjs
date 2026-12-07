#!/usr/bin/env node
// Packaged smoke test. Given an installed (NSIS), extracted (AppImage `squashfs-root`) or cargo
// release (`target/release`) layout, it:
//   1. resolves the sidecar exactly as the packaged shell's supervisor does: the app executable's
//      folder holds the bundled Node (`externalBin`), the app's resource folder holds
//      `engine/dist/main.js` (Windows and a cargo target folder: the executable's folder; Linux:
//      `<exe dir>/../lib/<productName>`). Nothing is searched for: a misplaced file fails;
//   2. checks that the app executable carries no E2E-only hook (the folder-picker preset);
//   3. starts a loopback fixture (`fixtures/probe-app`) with the HOST Node;
//   4. starts `<bundled-node> <entry> engine --stdio --data-dir <tmp>` from the entry's folder
//      with every PATH directory holding `node` or `verdict` removed;
//   5. checks `engine.ping` (and the version, with --expect-version), that the engine finds no
//      host Node and refuses a managed launch of a trusted folder with `node_missing`, and that
//      a Quick attach run against the fixture completes with passing tests;
//   6. shuts the engine down with `engine.shutdown`.
//
// The attach run needs the pinned Playwright Chromium: in Playwright's default cache
// (`playwright install chromium`) or in `PLAYWRIGHT_BROWSERS_PATH`.
//
// Usage:
//   node scripts/package/smoke.mjs <install-dir> [--expect-version <x.y.z>]

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const CALL_TIMEOUT_MS = 60_000;
const RUN_TIMEOUT_MS = 240_000;
const windows = process.platform === 'win32';
const nodeName = windows ? 'node.exe' : 'node';
/** `productName` in tauri.conf.json: Tauri's resource folder on Linux is `../lib/<productName>`. */
const PRODUCT_NAME = 'Verdict';
/** The shell executable: `mainBinaryName` defaults to the product name in a bundle. */
const APP_NAMES = windows
  ? [`${PRODUCT_NAME}.exe`, 'verdict-desktop.exe']
  : [PRODUCT_NAME, 'verdict-desktop'];
/** Compiled into the E2E build only (`e2e` cargo feature); a release must not contain it. */
const E2E_ONLY_MARKER = 'VERDICT_E2E_PICK_FOLDER_FILE';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function fail(message) {
  process.stderr.write(`[smoke] error: ${message}\n`);
  process.exit(1);
}

function log(message) {
  process.stderr.write(`[smoke] ${message}\n`);
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Cargo's own output folder (`target/<profile>`), where Tauri keeps resources next to the exe. */
function isCargoTargetDir(dir) {
  return isFile(join(dir, '..', 'CACHEDIR.TAG')) || isFile(join(dir, '..', '.rustc_info.json'));
}

/**
 * The app executable, the bundled Node and the engine entry, as the supervisor resolves them
 * (`SupervisorConfig::bundled`): `<exe_dir>/node` and `<resource_dir>/engine/dist/main.js`.
 */
function layout(root) {
  const exeDirs = windows ? [root] : [join(root, 'usr', 'bin'), root];
  let app;
  for (const dir of exeDirs) {
    app ??= APP_NAMES.map((name) => join(dir, name)).find(isFile);
  }
  if (app === undefined) {
    fail(`no app executable (${APP_NAMES.join(' or ')}) in ${exeDirs.join(' or ')}`);
  }
  const exeDir = dirname(app);
  const resourceDir =
    windows || isCargoTargetDir(exeDir) ? exeDir : join(exeDir, '..', 'lib', PRODUCT_NAME);
  const node = join(exeDir, nodeName);
  const entry = join(resourceDir, 'engine', 'dist', 'main.js');
  if (!isFile(node)) fail(`the bundled Node runtime is missing at ${node}`);
  if (!isFile(entry)) fail(`the engine entry point is missing at ${entry}`);
  if (!isAbsolute(node) || !isAbsolute(entry)) fail('the sidecar paths are not absolute');
  return { app, node, entry: resolve(entry) };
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
  // Inspector settings never reach the engine (the supervisor removes them too).
  for (const name of Object.keys(env)) {
    if (/^NODE_(OPTIONS|INSPECT)/i.test(name)) Reflect.deleteProperty(env, name);
  }
  return env;
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolvePort(address.port));
    });
  });
}

/** `fixtures/probe-app` on a free loopback port, started with the host Node. */
async function startFixture() {
  const port = await freePort();
  const child = spawn(process.execPath, [join(repoRoot, 'fixtures', 'probe-app', 'server.mjs')], {
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
    windowsHide: true,
  });
  const url = `http://127.0.0.1:${String(port)}/`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(url)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) fail(`the fixture did not answer at ${url}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
  return { url, stop: () => child.kill() };
}

/** A JSON-RPC client over the engine's stdio; collects `engine.event` notifications by run. */
function client(child, stderr) {
  const replies = new Map();
  const events = new Map();
  const waiters = new Map();
  let nextId = 1;
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      replies.get(message.id)?.(message);
      return;
    }
    if (message.method === 'engine.event') {
      const { runId, event } = message.params;
      events.set(runId, [...(events.get(runId) ?? []), event]);
      if (event.type === 'run_finished') waiters.get(runId)?.(event);
    }
  });
  const call = (method, params) =>
    new Promise((resolveReply) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        fail(`${method}: no answer within ${String(CALL_TIMEOUT_MS)} ms; stderr:\n${stderr()}`);
      }, CALL_TIMEOUT_MS);
      replies.set(id, (message) => {
        clearTimeout(timer);
        if (message.error !== undefined) {
          fail(`${method} failed: ${JSON.stringify(message.error)}\nstderr:\n${stderr()}`);
        }
        resolveReply(message.result);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const finished = (runId) =>
    new Promise((resolveRun) => {
      const done = events.get(runId)?.find((event) => event.type === 'run_finished');
      if (done !== undefined) {
        resolveRun(done);
        return;
      }
      const timer = setTimeout(() => {
        const seen = (events.get(runId) ?? []).map((event) => event.type).join(', ');
        fail(`run ${runId} did not finish within ${String(RUN_TIMEOUT_MS)} ms (events: ${seen})`);
      }, RUN_TIMEOUT_MS);
      waiters.set(runId, (event) => {
        clearTimeout(timer);
        resolveRun(event);
      });
    });
  return { call, finished };
}

/** A managed launch is refused with `node_missing`: no host Node, and the bundled one is not used. */
async function checkManagedRefusal(call, work) {
  const status = await call('engine.provisioning.status', {});
  const node = status.tools.find((tool) => tool.name === 'node');
  if (node?.found !== false || status.managedLaunch !== false) {
    fail(`the engine found a host Node without one on PATH: ${JSON.stringify(status.tools)}`);
  }
  const project = join(work, 'probe-app');
  cpSync(join(repoRoot, 'fixtures', 'probe-app'), project, { recursive: true });
  const prompt = await call('engine.workspace.trustStatus', { path: project });
  const trusted = await call('engine.workspace.trust', {
    path: project,
    canonicalPath: prompt.canonicalPath,
    scriptsHash: prompt.scriptsHash,
    lockfileHash: prompt.lockfileHash,
  });
  if (trusted.state !== 'trusted') fail(`trusting the fixture failed: ${JSON.stringify(trusted)}`);
  const refused = await call('engine.run.start', {
    target: { kind: 'managed', projectPath: trusted.canonicalPath },
    mode: 'quick',
  });
  if (refused.ok !== false || refused.code !== 'node_missing') {
    fail(`expected a node_missing refusal of the managed launch, got ${JSON.stringify(refused)}`);
  }
  log(`managed launch refused: ${refused.code} (${refused.message})`);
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
  const { app, node, entry } = layout(resolve(target));
  log(`app:   ${app}`);
  log(`node:  ${node}`);
  log(`entry: ${entry}`);
  if (readFileSync(app).includes(E2E_ONLY_MARKER)) {
    fail(`${app} contains the E2E-only folder-picker preset`);
  }

  const fixture = await startFixture();
  log(`fixture (host Node): ${fixture.url}`);
  const work = mkdtempSync(join(tmpdir(), 'verdict-smoke-'));
  const dataDir = join(work, 'data');
  const child = spawn(node, [entry, 'engine', '--stdio', '--data-dir', dataDir], {
    cwd: dirname(entry),
    env: strippedEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-16_384);
  });
  const exited = new Promise((resolveExit) => child.on('exit', resolveExit));
  process.on('exit', () => {
    fixture.stop();
    child.kill();
  });
  const { call, finished } = client(child, () => stderr);

  const ping = await call('engine.ping', { message: 'packaged smoke' });
  if (ping?.message !== 'packaged smoke') fail(`unexpected ping reply: ${JSON.stringify(ping)}`);
  if (expectedVersion !== undefined && ping.engineVersion !== expectedVersion) {
    fail(`expected engineVersion ${expectedVersion}, got ${JSON.stringify(ping)}`);
  }
  log(`ping answered: ${JSON.stringify(ping)}`);
  if (!existsSync(join(dataDir, 'verdict.db'))) fail('the engine did not open its database');

  await checkManagedRefusal(call, work);

  const startedAt = Date.now();
  const start = await call('engine.run.start', {
    target: { kind: 'attach', url: fixture.url },
    mode: 'quick',
  });
  if (start.ok !== true) fail(`the attach run was refused: ${JSON.stringify(start)}`);
  const { summary } = await finished(start.runId);
  const { tests } = summary;
  log(
    `attach run ${summary.status} in ${String(Date.now() - startedAt)} ms: ` +
      `${String(summary.pages.length)} page(s), ${String(tests.passed)}/${String(tests.total)} ` +
      `test(s) passed, score ${JSON.stringify(summary.score?.overall ?? null)}`,
  );
  if (summary.status !== 'completed' || summary.error !== null) {
    fail(`the attach run did not complete: ${JSON.stringify(summary)}\nstderr:\n${stderr}`);
  }
  if (tests.total === 0 || tests.passed === 0 || tests.failed > 0) {
    fail(`unexpected attach run tests: ${JSON.stringify(tests)}`);
  }

  const shutdown = await call('engine.shutdown', {});
  if (shutdown?.ok !== true) fail(`unexpected shutdown reply: ${JSON.stringify(shutdown)}`);
  child.stdin.end();
  const code = await exited;
  fixture.stop();
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  if (code !== 0) fail(`the engine exited with ${String(code)}; stderr:\n${stderr}`);
  log('engine shut down cleanly; packaged smoke passed');
}

await main();
