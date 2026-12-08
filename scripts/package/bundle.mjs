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
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appImageEnvironment } from './appimage-tools.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const desktop = join(root, 'apps', 'desktop');
const packageDir = join(root, 'target', 'package');
const windows = process.platform === 'win32';

function fail(message) {
  process.stderr.write(`[bundle] error: ${message}\n`);
  process.exit(1);
}

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: false });
  if (result.error !== undefined) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')} exited with ${String(result.status)}`);
  }
}

function stampManifest(path, name, version) {
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (manifest.name !== name) fail(`expected ${name} in ${path}`);
  // Deploy can hard-link package files. Replacing the staged manifest breaks the link
  // without changing the workspace package or a manifest in the pnpm store.
  const temporary = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`, {
      flag: 'wx',
    });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const versionIndex = process.argv.indexOf('--version', 2);
const version = versionIndex === -1 ? undefined : (process.argv[versionIndex + 1] ?? '');
if (version !== undefined && !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  fail('--version must be x.y.z with no leading zeros');
}

if (!process.argv.includes('--skip-stage')) {
  run(process.execPath, [join(root, 'scripts', 'package', 'stage.mjs')], root);
}

const configs = ['--config', join(desktop, 'src-tauri', 'tauri.bundle.conf.json')];
if (version !== undefined) {
  const engine = join(packageDir, 'engine');
  stampManifest(join(engine, 'package.json'), '@verdict/cli', version);
  stampManifest(
    join(engine, 'node_modules', '@verdict', 'core', 'package.json'),
    '@verdict/core',
    version,
  );
  const path = join(packageDir, 'version.conf.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version })}\n`);
  configs.push('--config', path);
}

// The Tauri CLI's JavaScript entry, run on this Node so no shell or `.cmd` shim is involved.
const tauriCli = join(desktop, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const env = windows ? process.env : await appImageEnvironment(join(packageDir, 'cache', 'xdg'));
run(
  process.execPath,
  // `--verbose` makes the bundler print the output of linuxdeploy and makensis on failure.
  [tauriCli, 'build', '--ci', '--verbose', '--bundles', windows ? 'nsis' : 'appimage', ...configs],
  desktop,
  env,
);
