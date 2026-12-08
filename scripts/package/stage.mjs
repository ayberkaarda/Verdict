#!/usr/bin/env node
// Stages what the desktop bundle ships next to the shell (ADR-0005, Packaging):
//
//   target/package/binaries/node-<target-triple>[.exe]  the pinned official Node binary
//                                                       (Tauri `externalBin`)
//   target/package/engine/                              the CLI entry point with core, shared
//                                                       and their production node_modules
//                                                       (Tauri resource `engine/`)
//
// The Node archive is downloaded from nodejs.org at the pinned version and checked against the
// pinned SHA-256 below before anything is extracted. The engine is a `pnpm deploy` of
// `@verdict/cli` with a hoisted node_modules, then loaded once with the staged Node to prove the
// native addons work on that runtime.
//
// Usage: node scripts/package/stage.mjs   (after `pnpm typecheck`, which builds every dist/)

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The bundled Node version. Keep equal to `.node-version` (the version CI builds with). */
export const NODE_VERSION = '22.23.2';

/** SHA-256 of the official archives, from https://nodejs.org/dist/v22.23.2/SHASUMS256.txt. */
export const NODE_ARCHIVES = {
  'x86_64-pc-windows-msvc': {
    file: `node-v${NODE_VERSION}-win-x64.zip`,
    sha256: '1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97',
    binary: `node-v${NODE_VERSION}-win-x64/node.exe`,
    license: `node-v${NODE_VERSION}-win-x64/LICENSE`,
    prebuilds: ['win32-x64'],
  },
  'x86_64-unknown-linux-gnu': {
    file: `node-v${NODE_VERSION}-linux-x64.tar.xz`,
    sha256: 'd60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307',
    binary: `node-v${NODE_VERSION}-linux-x64/bin/node`,
    license: `node-v${NODE_VERSION}-linux-x64/LICENSE`,
    // Only the glibc build: the bundled Node is glibc, so better-sqlite3 never picks the musl
    // one, and linuxdeploy fails the AppImage on an ELF file whose libc it cannot resolve.
    prebuilds: ['linux-x64'],
  },
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = join(root, 'target', 'package');
const cacheDir = join(out, 'cache');
const binariesDir = join(out, 'binaries');
const engineDir = join(out, 'engine');

function log(message) {
  process.stderr.write(`[stage] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[stage] error: ${message}\n`);
  process.exit(1);
}

/** The host target triple, as Tauri names `externalBin` files. */
function hostTriple() {
  const output = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  const host = /^host: (\S+)$/m.exec(output)?.[1];
  if (host === undefined) fail('cannot read the host target triple from `rustc -vV`');
  return host;
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Downloads the pinned archive (or reuses the cached copy) and verifies its checksum. */
async function fetchArchive(archive) {
  mkdirSync(cacheDir, { recursive: true });
  const path = join(cacheDir, archive.file);
  if (existsSync(path) && sha256(path) === archive.sha256) {
    log(`using cached ${archive.file}`);
    return path;
  }
  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${archive.file}`;
  log(`downloading ${url}`);
  const response = await fetch(url, { redirect: 'error' });
  if (!response.ok) fail(`download failed: HTTP ${String(response.status)}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== archive.sha256) {
    fail(`checksum mismatch for ${archive.file}: expected ${archive.sha256}, got ${actual}`);
  }
  writeFileSync(path, bytes);
  log(`verified ${archive.file} (sha256 ${actual})`);
  return path;
}

/** Extracts the Node binary and its licence from the verified archive. */
function stageNode(archive, archivePath, triple) {
  const scratch = join(out, 'extract');
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  // bsdtar (Windows 10+) reads zip archives; GNU tar on Linux reads tar.xz.
  const tar =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  execFileSync(tar, ['-xf', archivePath, '-C', scratch, archive.binary, archive.license], {
    stdio: 'inherit',
  });
  rmSync(binariesDir, { recursive: true, force: true });
  mkdirSync(binariesDir, { recursive: true });
  const extension = triple.includes('windows') ? '.exe' : '';
  const target = join(binariesDir, `node-${triple}${extension}`);
  copyFileSync(join(scratch, archive.binary), target);
  if (extension === '') chmodSync(target, 0o755);
  copyFileSync(join(scratch, archive.license), join(out, 'NODE_LICENSE'));
  rmSync(scratch, { recursive: true, force: true });
  return target;
}

/** Removes files the engine never loads at run time. */
function prune(dir, archive) {
  let removed = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (/\.(?:map|d\.ts|d\.mts|d\.cts)$/.test(entry.name)) {
        rmSync(path, { force: true });
        removed += 1;
      }
    }
  };
  walk(dir);
  const modules = join(dir, 'node_modules');
  for (const path of [
    join(dir, 'pnpm-lock.yaml'),
    join(dir, 'pnpm-workspace.yaml'),
    join(modules, '.bin'),
    join(modules, '.pnpm'),
    join(modules, '.modules.yaml'),
    join(modules, '@types'),
    // better-sqlite3 ships the SQLite sources and Node-API prebuilds for every platform.
    join(modules, 'better-sqlite3', 'deps'),
    join(modules, 'better-sqlite3', 'src'),
  ]) {
    rmSync(path, { recursive: true, force: true });
  }
  const prebuilds = join(modules, 'better-sqlite3', 'prebuilds');
  if (existsSync(prebuilds)) {
    for (const name of readdirSync(prebuilds)) {
      if (!archive.prebuilds.some((keep) => name === `${keep}.node`)) {
        rmSync(join(prebuilds, name), { force: true });
      }
    }
  }
  log(`pruned ${String(removed)} type and source map files`);
}

/** Finds the JS entry installed by pnpm/action-setup, npm, or Corepack. */
function pnpmEntry() {
  const isEntry = (path) => /[/\\]pnpm\.[cm]?js$/i.test(path) && existsSync(path);
  const caller = process.env.npm_execpath;
  if (caller !== undefined && isEntry(caller)) return resolve(caller);

  const pathDirs = (process.env.PATH ?? '')
    .split(delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, '$1'));
  for (const dir of new Set([process.env.PNPM_HOME, ...pathDirs])) {
    if (!dir) continue;
    const shim = join(dir, 'pnpm');
    if (existsSync(shim)) {
      const target = realpathSync(shim);
      if (isEntry(target)) return target;
    }
    for (const modules of [
      join(dir, '..'),
      join(dir, 'node_modules'),
      join(dir, '..', 'lib', 'node_modules'),
    ]) {
      const pkg = join(modules, 'pnpm', 'package.json');
      if (existsSync(pkg)) {
        const { bin } = JSON.parse(readFileSync(pkg, 'utf8'));
        const entry = typeof bin === 'string' ? bin : bin?.pnpm;
        if (typeof entry === 'string' && isEntry(resolve(dirname(pkg), entry))) {
          return resolve(dirname(pkg), entry);
        }
      }
      const corepack = join(modules, 'corepack', 'dist', 'pnpm.js');
      if (isEntry(corepack)) return resolve(corepack);
    }
  }
  fail('cannot locate the pnpm JavaScript entry in npm_execpath, PNPM_HOME or PATH');
}

/** `pnpm deploy` of the CLI with its production dependencies in a flat node_modules. */
function stageEngine(archive) {
  const entry = join(root, 'packages', 'cli', 'dist', 'main.js');
  if (!existsSync(entry)) fail(`${entry} is missing: run \`pnpm typecheck\` first`);
  const pnpm = pnpmEntry();
  rmSync(engineDir, { recursive: true, force: true });
  const result = spawnSync(
    process.execPath,
    [
      pnpm,
      '--filter',
      '@verdict/cli',
      'deploy',
      '--prod',
      '--config.node-linker=hoisted',
      engineDir,
    ],
    { cwd: root, stdio: 'inherit', shell: false },
  );
  if (result.error !== undefined) fail(`pnpm deploy: ${result.error.message}`);
  if (result.status !== 0) fail('pnpm deploy failed');
  prune(engineDir, archive);
  copyFileSync(join(out, 'NODE_LICENSE'), join(engineDir, 'NODE_LICENSE'));
  return join(engineDir, 'dist', 'main.js');
}

/** Loads the native addons with the staged Node: catches an ABI or platform mismatch early. */
function checkNativeAddons(node) {
  const script = [
    "const { createRequire } = require('node:module');",
    "const load = createRequire(require('node:path').join(process.cwd(), 'package.json'));",
    "const Database = load('better-sqlite3');",
    "const db = new Database(':memory:');",
    "if (db.prepare('select 1 as one').get().one !== 1) throw new Error('sqlite');",
    'db.close();',
    "load('@napi-rs/keyring');",
    "process.stdout.write(process.version + ' modules=' + process.versions.modules);",
  ].join('\n');
  const result = spawnSync(node, ['-e', script], { cwd: engineDir, encoding: 'utf8' });
  if (result.status !== 0) fail(`the staged Node cannot load the native addons:\n${result.stderr}`);
  if (!result.stdout.startsWith(`v${NODE_VERSION} `)) {
    fail(`the staged Node reports ${result.stdout}, expected v${NODE_VERSION}`);
  }
  log(`native addons load on the staged Node (${result.stdout})`);
}

function directorySize(dir) {
  let bytes = 0;
  let files = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        bytes += statSync(path).size;
        files += 1;
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

async function main() {
  const pinned = readFileSync(join(root, '.node-version'), 'utf8').trim();
  if (pinned !== NODE_VERSION) {
    fail(`.node-version is ${pinned} but the bundled Node is pinned to ${NODE_VERSION}`);
  }
  const triple = hostTriple();
  const archive = NODE_ARCHIVES[triple];
  if (archive === undefined) fail(`no pinned Node archive for ${triple}`);

  const archivePath = await fetchArchive(archive);
  const node = stageNode(archive, archivePath, triple);
  log(`staged ${node}`);
  const entry = stageEngine(archive);
  checkNativeAddons(node);
  const { bytes, files } = directorySize(engineDir);
  log(`staged ${entry} (${String(files)} files, ${(bytes / 1024 / 1024).toFixed(1)} MiB)`);
}

await main();
