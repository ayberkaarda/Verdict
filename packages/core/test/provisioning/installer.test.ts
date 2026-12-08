import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  installerEnv,
  playwrightInstaller,
  type InstallerProgress,
} from '../../src/provisioning/index.js';
import { tempDir } from './helpers.js';

// A stand-in for Playwright's CLI: prints its progress lines and grows an archive in TMP.
const FAKE_CLI = `
const fs = require('node:fs');
const path = require('node:path');
const mode = process.env.FAKE_MODE;
const dir = path.join(process.env.TMP, 'playwright-download-1');
fs.mkdirSync(dir, { recursive: true });
const zip = path.join(dir, 'chrome-headless-shell-win64.zip');
console.log('Downloading Chrome Headless Shell 159.0.8154.6 from https://cdn.example/x.zip');
fs.writeFileSync(zip, Buffer.alloc(4096));
console.log('|■■■■■■■■                                                                        |  10% of 0.1 MiB');
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'fail') { console.error('Error: connect ECONNREFUSED'); process.exit(1); }
else {
  setTimeout(() => {
    console.log('|■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■| 100% of 0.1 MiB');
    console.log('Chrome Headless Shell downloaded to ' + process.env.PLAYWRIGHT_BROWSERS_PATH);
    if (mode === 'two') {
      console.log('Downloading FFmpeg playwright build v1011 from https://cdn.example/f.zip');
      setTimeout(() => {
        console.log('|■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■| 100% of 0.1 MiB');
      }, 400);
    }
  }, 400);
}
`;

let root: ReturnType<typeof tempDir>;
let cli: string;
let staging: string;
let browsers: string;

beforeEach(() => {
  root = tempDir('verdict-installer-');
  cli = join(root.dir, 'scripts', 'fake-cli.cjs');
  mkdirSync(join(root.dir, 'scripts'));
  writeFileSync(cli, FAKE_CLI);
  staging = join(root.dir, 'staging');
  browsers = join(root.dir, 'browsers');
  mkdirSync(staging);
  mkdirSync(browsers);
});

afterEach(() => {
  root.cleanup();
});

function run(
  mode: string,
  signal: AbortSignal,
  updates: InstallerProgress[],
  extra: { taskkillPath?: string; killTimeoutMs?: number } = {},
) {
  return playwrightInstaller({ cliPath: cli, env: { ...process.env, FAKE_MODE: mode }, ...extra })({
    browsersDir: browsers,
    stagingDir: staging,
    signal,
    report: (progress) => updates.push(progress),
  });
}

describe("Playwright's installer", () => {
  it('drops download overrides and keeps temporary files in the staging folder', () => {
    const env = installerEnv(
      {
        PATH: '/usr/bin',
        PLAYWRIGHT_DOWNLOAD_HOST: 'https://evil.example',
        playwright_chromium_download_host: 'https://evil.example',
        PW_TEST_CDN_THAT_SHOULD_WORK: 'https://evil.example',
        NODE_OPTIONS: '--require /tmp/x.js',
        TEMP: '/elsewhere',
        HTTPS_PROXY: 'http://proxy.example:8080',
        all_proxy: 'socks5://proxy.example',
        npm_config_https_proxy: 'http://proxy.example',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
        NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
        SSL_CERT_FILE: '/tmp/ca.pem',
        NODE_PATH: '/tmp/modules',
        ELECTRON_RUN_AS_NODE: '1',
      },
      '/data/browsers',
      '/data/staging',
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      PLAYWRIGHT_BROWSERS_PATH: '/data/browsers',
      TMP: '/data/staging',
      TEMP: '/data/staging',
      TMPDIR: '/data/staging',
    });
  });

  it('reports resolving, downloading with bytes from the archive, then extracting', async () => {
    const updates: InstallerProgress[] = [];
    await run('ok', new AbortController().signal, updates);
    const phases = [...new Set(updates.map((update) => update.phase))];
    expect(phases).toEqual(['resolving', 'downloading', 'extracting']);
    const total = Math.ceil((0.1 + 0.05) * 1024 * 1024);
    expect(updates.some((update) => update.phase === 'downloading' && update.bytes === 4096)).toBe(
      true,
    );
    expect(updates.at(-1)).toEqual({ phase: 'extracting', bytes: total, total });
    for (const update of updates) {
      if (update.total !== null) expect(update.bytes).toBeLessThanOrEqual(update.total);
    }
  }, 20_000);

  it('keeps the finished archives as the total while the next one starts', async () => {
    const updates: InstallerProgress[] = [];
    await run('two', new AbortController().signal, updates);
    const archive = Math.ceil((0.1 + 0.05) * 1024 * 1024);
    const second = updates.findIndex(
      (update, index) => index > 0 && update.phase === 'downloading' && update.bytes >= archive,
    );
    expect(second).toBeGreaterThan(0);
    // No indeterminate gap after the first archive: its size stays the known total.
    for (const update of updates.slice(second)) expect(update.total).not.toBeNull();
    expect(updates.at(-1)).toEqual({ phase: 'extracting', bytes: 2 * archive, total: 2 * archive });
  }, 20_000);

  it('fails with the reason the installer printed', async () => {
    await expect(run('fail', new AbortController().signal, [])).rejects.toThrow(
      /exited with code 1: Error: connect ECONNREFUSED/,
    );
  }, 20_000);

  it('stops the installer when aborted', async () => {
    const controller = new AbortController();
    const updates: InstallerProgress[] = [];
    const pending = run('hang', controller.signal, updates);
    await expect.poll(() => updates.some((update) => update.phase === 'downloading')).toBe(true);
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
  }, 20_000);
  it('still cancels when the tree kill cannot be started', async () => {
    const controller = new AbortController();
    const updates: InstallerProgress[] = [];
    const pending = run('hang', controller.signal, updates, {
      taskkillPath: join(root.dir, 'missing', 'taskkill.exe'),
      killTimeoutMs: 3_000,
    });
    await expect.poll(() => updates.some((update) => update.phase === 'downloading')).toBe(true);
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
  }, 20_000);
});
