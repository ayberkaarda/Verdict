import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ProvisioningProgressParamsSchema,
  ProvisioningStatusSchema,
  type ProvisioningProgressParams,
} from '@verdict/shared';
import {
  ProvisioningService,
  appDataChromiumExecutable,
  pinnedChromium,
  resolveBrowserLocation,
  useAppDataBrowsers,
  type BrowserInstaller,
} from '../../src/provisioning/index.js';
import { fakeInstaller, hangingInstaller, pathOf, tempDir, writeBuild } from './helpers.js';

function share(entry: ProvisioningProgressParams): number | null {
  return entry.total === null || entry.total === 0 ? null : entry.bytes / entry.total;
}

let data: ReturnType<typeof tempDir>;
let progress: ProvisioningProgressParams[];

beforeEach(() => {
  data = tempDir('verdict-app-');
  progress = [];
});

afterEach(() => {
  useAppDataBrowsers(undefined);
  data.cleanup();
});

function service(installer: BrowserInstaller, env: NodeJS.ProcessEnv = pathOf()) {
  let next = 0;
  return new ProvisioningService({
    appDataDir: data.dir,
    env,
    installer,
    readVersion: () => Promise.resolve(null),
    newId: () => `dl-${String((next += 1))}`,
    onProgress: (params) => {
      progress.push(ProvisioningProgressParamsSchema.parse(params));
    },
  });
}

describe('browser provisioning', () => {
  it('never lets the progress share drop when the next archive starts', async () => {
    // Playwright fetches the browser, then smaller archives; each start grows the total.
    const installer: BrowserInstaller = async ({ report }) => {
      report({ phase: 'resolving', bytes: 0, total: null });
      for (const bytes of [0, 450, 900]) report({ phase: 'downloading', bytes, total: 900 });
      report({ phase: 'extracting', bytes: 900, total: 900 });
      report({ phase: 'downloading', bytes: 900, total: 900 });
      for (const bytes of [900, 950, 1_000]) report({ phase: 'downloading', bytes, total: 1_000 });
      report({ phase: 'extracting', bytes: 1_000, total: 1_000 });
      await Promise.resolve();
      writeBuild(data.dir);
    };
    const provisioning = new ProvisioningService({
      appDataDir: data.dir,
      env: pathOf(),
      installer,
      readVersion: () => Promise.resolve(null),
      progressIntervalMs: 0,
      onProgress: (params) => {
        progress.push(ProvisioningProgressParamsSchema.parse(params));
      },
    });
    await provisioning.install();
    await provisioning.settled();

    const shares = progress.map(share).filter((value): value is number => value !== null);
    expect(shares.length).toBeGreaterThan(5);
    for (let index = 1; index < shares.length; index += 1) {
      expect(shares[index]).toBeGreaterThanOrEqual(shares[index - 1] ?? 0);
    }
    for (const entry of progress) {
      if (entry.total !== null) expect(entry.bytes).toBeLessThanOrEqual(entry.total);
    }
    // Once the real bytes catch up, the counts are the installer's own.
    expect(progress.at(-1)).toMatchObject({ phase: 'done', bytes: 1_000, total: 1_000 });
  });

  it('reports the pinned Chromium as missing, then downloads it with throttled progress', async () => {
    const provisioning = service(fakeInstaller(data.dir, 200, 50_000));
    const before = ProvisioningStatusSchema.parse(await provisioning.status());
    expect(before.browser).toEqual({
      state: 'missing',
      location: 'app_data',
      expectedVersion: pinnedChromium().version,
      installedVersion: null,
      downloadId: null,
    });
    expect(before.managedLaunch).toBe(false);

    const started = await provisioning.install();
    expect(started).toEqual({ ok: true, downloadId: 'dl-1', alreadyInstalled: false });
    // A second call while it runs joins the running download.
    await expect(provisioning.install()).resolves.toEqual(started);
    expect((await provisioning.status()).browser).toMatchObject({
      state: 'downloading',
      downloadId: 'dl-1',
    });
    await provisioning.settled();

    const phases = progress.map((entry) => entry.phase);
    expect(phases[0]).toBe('resolving');
    expect(phases.slice(-3)).toEqual(['extracting', 'verifying', 'done']);
    // 200 byte updates in one burst are coalesced.
    expect(phases.filter((phase) => phase === 'downloading').length).toBeLessThan(10);
    expect(progress.every((entry) => entry.downloadId === 'dl-1')).toBe(true);
    expect(progress.at(-1)).toMatchObject({ bytes: 50_000, total: 50_000 });

    const after = await provisioning.status();
    expect(after.browser).toMatchObject({
      state: 'installed',
      installedVersion: pinnedChromium().version,
    });
    await expect(provisioning.install()).resolves.toEqual({
      ok: true,
      downloadId: null,
      alreadyInstalled: true,
    });
    // No staging folder is left behind.
    expect(readdirSync(data.dir)).toEqual(['browsers']);
  });

  it('cancels a download and removes its partial files', async () => {
    const provisioning = service(hangingInstaller(data.dir));
    const started = await provisioning.install();
    if (!started.ok || started.downloadId === null) throw new Error('not started');
    await expect(provisioning.cancel('other')).resolves.toEqual({ cancelled: false });
    // Let the installer write its partial build.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const location = resolveBrowserLocation({ appDataDir: data.dir, env: {} });
    expect(existsSync(location.buildDir)).toBe(true);

    await expect(provisioning.cancel(started.downloadId)).resolves.toEqual({ cancelled: true });
    expect(existsSync(location.buildDir)).toBe(false);
    expect(readdirSync(data.dir)).toEqual(['browsers']);
    expect(progress.at(-1)).toMatchObject({ phase: 'cancelled', downloadId: started.downloadId });
    await expect(provisioning.cancel(started.downloadId)).resolves.toEqual({ cancelled: false });
    expect((await provisioning.status()).browser.state).toBe('missing');
  });

  it('reports a failure, never uses a partial build, and can be retried', async () => {
    let attempts = 0;
    const provisioning = service(async (run) => {
      attempts += 1;
      if (attempts === 1) {
        writeBuild(data.dir, false);
        throw new Error(`network unreachable at ${join(data.dir, 'x')}`);
      }
      if (attempts === 2) return; // exits cleanly without a complete build
      await fakeInstaller(data.dir)(run);
    });

    await provisioning.install();
    await provisioning.settled();
    expect(progress.at(-1)).toMatchObject({ phase: 'failed' });
    expect(progress.at(-1)?.message).toMatch(/network unreachable/);
    expect((await provisioning.status()).browser.state).toBe('missing');

    await provisioning.install();
    await provisioning.settled();
    expect(progress.at(-1)).toMatchObject({
      phase: 'failed',
      message: 'the downloaded browser is incomplete',
    });

    await provisioning.install();
    await provisioning.settled();
    expect(progress.at(-1)?.phase).toBe('done');
    expect((await provisioning.status()).browser.state).toBe('installed');
  });

  it('uses a pre-provisioned PLAYWRIGHT_BROWSERS_PATH as is and never downloads into it', async () => {
    const external = tempDir('verdict-pw-');
    try {
      let called = false;
      const provisioning = service(
        () => {
          called = true;
          return Promise.resolve();
        },
        { ...pathOf(), PLAYWRIGHT_BROWSERS_PATH: external.dir },
      );
      const status = await provisioning.status();
      expect(status.browser).toMatchObject({ location: 'env', state: 'missing' });
      await expect(provisioning.install()).resolves.toMatchObject({
        ok: false,
        code: 'env_managed',
      });
      expect(called).toBe(false);
      expect(readdirSync(external.dir)).toEqual([]);
    } finally {
      external.cleanup();
    }
  });

  it('points Chromium launches at the complete app data install only', () => {
    useAppDataBrowsers(data.dir);
    expect(appDataChromiumExecutable({})).toBeUndefined();
    writeBuild(data.dir, false);
    expect(appDataChromiumExecutable({})).toBeUndefined();
    writeBuild(data.dir, true);
    const location = resolveBrowserLocation({ appDataDir: data.dir, env: {} });
    expect(appDataChromiumExecutable({})).toBe(location.executablePath);
    // A pre-provisioned path wins: Playwright then uses it by itself.
    expect(appDataChromiumExecutable({ PLAYWRIGHT_BROWSERS_PATH: data.dir })).toBeUndefined();
  });
});

describe('download leftovers across engine processes', () => {
  function leftovers() {
    const staging = join(data.dir, 'browser-download-old');
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, 'archive.zip'), 'partial');
    const build = writeBuild(data.dir, false);
    return { staging, build };
  }

  it('sweeps an interrupted download at start when its lock holder is gone', async () => {
    const { staging, build } = leftovers();
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(data.dir, 'browser-download.lock'), String(gone));
    await expect(service(fakeInstaller(data.dir)).sweep()).resolves.toBe(true);
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(build)).toBe(false);
    expect(existsSync(join(data.dir, 'browser-download.lock'))).toBe(false);
  });

  it("never touches another live engine's download", async () => {
    const { staging, build } = leftovers();
    // The parent of this test process stands in for another engine that is downloading.
    writeFileSync(join(data.dir, 'browser-download.lock'), String(process.ppid));
    const svc = service(fakeInstaller(data.dir));
    await expect(svc.sweep()).resolves.toBe(false);
    await svc.install();
    await svc.settled();
    expect(progress.at(-1)).toMatchObject({ phase: 'failed' });
    expect(progress.at(-1)?.message).toContain('another Verdict process');
    expect(existsSync(staging)).toBe(true);
    expect(existsSync(build)).toBe(true);
  });
});
