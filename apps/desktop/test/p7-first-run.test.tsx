import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDemoSystemBackend } from '../src/dev/demo-system';
import {
  type DownloadState,
  SETUP_DISMISSED_KEY,
  applyProgress,
  createProvisioningStore,
  firstRunReason,
} from '../src/engine/provisioning-store';
import type { ProvisioningStatus, SystemBackend } from '../src/engine/system-backend';
import { FirstRunView } from '../src/screens/FirstRunScreen';
import {
  browserCardState,
  failureTitle,
  hostChip,
  hostRows,
  progressView,
  setupFooter,
} from '../src/ui/provisioning';

const memory = () => {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
};

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const status = (over: Partial<ProvisioningStatus> = {}): ProvisioningStatus => ({
  tools: [{ name: 'node', found: true, path: 'C:\\node.exe', version: '22.12.0' }],
  browser: {
    state: 'installed',
    location: 'app_data',
    expectedVersion: '141.0',
    installedVersion: '141.0',
    downloadId: null,
  },
  managedLaunch: true,
  checkedAt: 1,
  ...over,
});

const IDLE: DownloadState = {
  phase: 'idle',
  downloadId: null,
  bytes: 0,
  total: null,
  message: null,
  refusal: null,
  firstAt: null,
  firstBytes: 0,
  lastAt: null,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('when the first-run screen opens', () => {
  it('opens for a missing browser, always, and for missing tools until dismissed', () => {
    const missing = status({
      browser: { ...status().browser, state: 'missing', installedVersion: null },
    });
    expect(firstRunReason(missing, true)).toBe('browser');
    const noNode = status({ tools: [{ name: 'node', found: false }], managedLaunch: false });
    expect(firstRunReason(noNode, false)).toBe('tools');
    expect(firstRunReason(noNode, true)).toBeNull();
    expect(firstRunReason(status(), false)).toBeNull();
  });

  it('opens on the first status only; dismissing past missing tools is remembered', async () => {
    const storage = memory();
    const store = createProvisioningStore(createDemoSystemBackend({ node: false }), { storage });
    expect(store.getState().setup).toBe('pending');
    await store.getState().refresh();
    expect(store.getState().setup).toBe('open');
    store.getState().closeSetup(true);
    expect(storage.values.get(SETUP_DISMISSED_KEY)).toBe('1');
    await store.getState().refresh();
    expect(store.getState().setup).toBe('closed');

    const again = createProvisioningStore(createDemoSystemBackend({ node: false }), { storage });
    await again.getState().refresh();
    expect(again.getState().setup).toBe('closed');
  });

  it('never blocks the app when the status cannot be read', async () => {
    const backend = createDemoSystemBackend();
    vi.spyOn(backend, 'provisioningStatus').mockRejectedValue(new Error('engine starting'));
    const store = createProvisioningStore(backend);
    await store.getState().refresh();
    expect(store.getState().check).toBe('error');
    expect(store.getState().setup).toBe('pending');
  });
});

describe('first-run host tools', () => {
  it('shows Node.js missing with attach mode as the way on', async () => {
    const store = createProvisioningStore(createDemoSystemBackend({ node: false }));
    await store.getState().refresh();
    const { status: found } = store.getState();
    const rows = hostRows(found, false);
    expect(rows.map((row) => [row.key, row.state, row.status])).toEqual([
      ['node', 'missing', 'Not found'],
      ['pm', 'missing', 'Not found'],
      ['engine', 'bundled', 'Bundled'],
    ]);
    expect(hostChip(found, false)).toEqual({ label: 'Attach only', tone: 'warn' });
    const footer = setupFooter(found, false, 'done');
    expect(footer).toMatchObject({ ready: true, continueLabel: 'Continue in attach mode' });

    const html = renderToStaticMarkup(<FirstRunView state={store.getState()} />);
    expect(html).toContain('Managed launch is off: Node.js was not found');
    expect(html).toContain('Continue in attach mode');
    expect(html).toContain('nodejs.org/en/download');
  });

  it('lists found tools with versions and the managers that are missing', async () => {
    const store = createProvisioningStore(createDemoSystemBackend());
    await store.getState().refresh();
    const rows = hostRows(store.getState().status, false);
    expect(rows[0]).toMatchObject({ state: 'found', status: 'v22.12.0', subMono: true });
    expect(rows[1]?.sub).toBe('npm 10.9.2 and pnpm 9.15.0 found · yarn and bun not installed');
    expect(
      hostRows(null, true).every((row) => row.key === 'engine' || row.state === 'checking'),
    ).toBe(true);
  });
});

describe('Chromium download', () => {
  it('starts only on the click, then reports progress until done', async () => {
    const backend = createDemoSystemBackend({
      browser: 'missing',
      tickMs: 1,
      bytesPerTick: 40_000_000,
    });
    const install = vi.spyOn(backend, 'installBrowser');
    const store = createProvisioningStore(backend);
    await store.getState().refresh();
    expect(store.getState().setup).toBe('open');
    expect(install).not.toHaveBeenCalled();
    expect(browserCardState(store.getState().status, store.getState().download)).toBe('idle');

    expect(renderToStaticMarkup(<FirstRunView state={store.getState()} />)).toContain(
      'Download Chromium',
    );

    // Every download state the screen went through, with its render.
    const seen: { download: DownloadState; html: string }[] = [];
    const stop = store.subscribe((state, prev) => {
      if (state.download !== prev.download) {
        seen.push({
          download: state.download,
          html: renderToStaticMarkup(<FirstRunView state={state} />),
        });
      }
    });
    await store.getState().startDownload();
    expect(install).toHaveBeenCalledTimes(1);
    expect(store.getState().download.downloadId).toBe('dl-1');
    await until(() => store.getState().status?.browser.state === 'installed');
    stop();

    const progress = seen.find((entry) => entry.download.phase === 'downloading');
    expect(progress?.download.total).toBe(172_400_000);
    expect(progress?.download.bytes).toBeGreaterThan(0);
    expect(progress?.html).toContain('role="progressbar"');
    expect(progress?.html).toContain('data-testid="cancel-download"');
    expect(seen.map((entry) => entry.download.phase)).toContain('done');
    const done = store.getState();
    expect(done.download.phase).toBe('done');
    expect(browserCardState(done.status, done.download)).toBe('done');
    expect(setupFooter(done.status, false, 'done')).toMatchObject({
      ready: true,
      continueLabel: 'Open Dashboard',
    });
  });

  it('cancels a running download and offers the button again', async () => {
    const backend = createDemoSystemBackend({ browser: 'missing', tickMs: 5, bytesPerTick: 1 });
    const store = createProvisioningStore(backend);
    await store.getState().refresh();
    await store.getState().startDownload();
    await until(() => store.getState().download.phase === 'downloading');
    await store.getState().cancelDownload();
    const after = store.getState();
    expect(after.download.phase).toBe('cancelled');
    expect(browserCardState(after.status, after.download)).toBe('cancelled');
    await store.getState().refresh();
    expect(store.getState().status?.browser.state).toBe('missing');
  });

  it('fails with the reason, and retry starts a new download', async () => {
    const backend = createDemoSystemBackend({
      browser: 'missing',
      download: 'fail',
      failAtBytes: 3_000_000,
      tickMs: 1,
      bytesPerTick: 2_000_000,
    });
    const store = createProvisioningStore(backend);
    await store.getState().refresh();
    await store.getState().startDownload();
    await until(() => store.getState().download.phase === 'failed');
    const failed = store.getState().download;
    expect(failed.message).toBe('the connection was reset');
    expect(failureTitle(failed)).toBe('Download failed at 3.0 MB: the connection was reset');
    expect(browserCardState(store.getState().status, failed)).toBe('failed');

    await store.getState().startDownload();
    expect(store.getState().download.downloadId).toBe('dl-2');
  });

  it('explains a browser that comes from PLAYWRIGHT_BROWSERS_PATH', async () => {
    const backend: SystemBackend = {
      ...createDemoSystemBackend({ browser: 'missing' }),
      installBrowser: () =>
        Promise.resolve({ ok: false, code: 'env_managed', message: 'managed elsewhere' }),
    };
    const store = createProvisioningStore(backend);
    await store.getState().startDownload();
    const { download } = store.getState();
    expect(download).toMatchObject({ phase: 'failed', refusal: 'env_managed' });
    expect(failureTitle(download)).toBe('The browser comes from PLAYWRIGHT_BROWSERS_PATH');
  });

  it('ignores progress of another download and after the download ended', () => {
    const running: DownloadState = { ...IDLE, phase: 'downloading', downloadId: 'a' };
    const other = applyProgress(
      running,
      { downloadId: 'b', phase: 'downloading', bytes: 5, total: 10 },
      1,
    );
    expect(other).toBe(running);
    const cancelled: DownloadState = { ...IDLE, phase: 'cancelled', downloadId: 'a' };
    expect(
      applyProgress(cancelled, { downloadId: 'a', phase: 'downloading', bytes: 5, total: 10 }, 1),
    ).toBe(cancelled);
  });

  it('shows bytes, percent, rate and time left', () => {
    const view = progressView({
      ...IDLE,
      phase: 'downloading',
      downloadId: 'a',
      bytes: 84_200_000,
      total: 172_400_000,
      firstAt: 0,
      firstBytes: 0,
      lastAt: 8_100,
    });
    expect(view).toMatchObject({
      percent: 48,
      received: '84.2 MB',
      total: '172.4 MB',
      detail: '10.4 MB/s · about 9 s left',
    });
    expect(view.fraction).toBeCloseTo(0.488, 3);
  });
});
