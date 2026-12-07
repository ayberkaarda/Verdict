#!/usr/bin/env node
// Builds the desktop bundle for the host platform: NSIS on Windows, AppImage on Linux.
//
//   1. stages the pinned Node and the engine (scripts/package/stage.mjs)
//   2. runs `tauri build` with tauri.bundle.conf.json layered over tauri.conf.json, which adds
//      the staged Node as `externalBin` and the engine as the `engine/` resource
//
// Usage: node scripts/package/bundle.mjs [--version <x.y.z>] [--skip-stage]
// Output: target/release/bundle/{nsis,appimage}/

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const desktop = join(root, 'apps', 'desktop');
const windows = process.platform === 'win32';

function fail(message) {
  process.stderr.write(`[bundle] error: ${message}\n`);
  process.exit(1);
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: false });
  if (result.error !== undefined) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0)
    fail(`${command} ${args.join(' ')} exited with ${String(result.status)}`);
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const version = option('--version');
if (version !== undefined && !/^\d+\.\d+\.\d+$/.test(version)) {
  fail(`--version must be x.y.z, got ${version}`);
}

if (!process.argv.includes('--skip-stage')) {
  run(process.execPath, [join(root, 'scripts', 'package', 'stage.mjs')], root);
}

const configs = ['--config', join(desktop, 'src-tauri', 'tauri.bundle.conf.json')];
if (version !== undefined) {
  const path = join(root, 'target', 'package', 'version.conf.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version })}\n`);
  configs.push('--config', path);
}

// The Tauri CLI's JavaScript entry, run on this Node so no shell or `.cmd` shim is involved.
const tauriCli = join(desktop, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
run(
  process.execPath,
  [tauriCli, 'build', '--ci', '--bundles', windows ? 'nsis' : 'appimage', ...configs],
  desktop,
);
