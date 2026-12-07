import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { LaunchSwitch, radioKeyTarget } from '../src/components/ManagedLaunch';
import { ShareReportHost } from '../src/components/ShareReportDialog';
import { createDemoSystemBackend, demoConsentHistory } from '../src/dev/demo-system';
import { createProvisioningStore } from '../src/engine/provisioning-store';
import type { ProvisioningProgressParams, SystemBackend } from '../src/engine/system-backend';
import { FirstRunView } from '../src/screens/FirstRunScreen';
import { createConsentHistoryList } from '../src/ui/consent-history';
import { browserCardState, statusRetryDelay } from '../src/ui/provisioning';

const progress = (
  downloadId: string,
  phase: ProvisioningProgressParams['phase'],
  bytes: number,
): ProvisioningProgressParams => ({ downloadId, phase, bytes, total: 100 });

function wired(over: Partial<SystemBackend> = {}) {
  let emit: (event: ProvisioningProgressParams) => void = () => undefined;
  const backend: SystemBackend = {
    ...createDemoSystemBackend({ browser: 'missing' }),
    onProvisioningProgress: (listener) => {
      emit = listener;
      return () => undefined;
    },
    ...over,
  };
  return {
    backend,
    emit: (event: ProvisioningProgressParams) => {
      emit(event);
    },
  };
}

describe('p7 UI review fixes', () => {
  it('finding 1: a filter change clears the previous kind rows and cursor', async () => {
    const history = demoConsentHistory(Date.now());
    const backend = createDemoSystemBackend({ history });
    const list = createConsentHistoryList(backend, 2);
    await list.getState().reload();
    expect(list.getState().nextCursor).not.toBeNull();
    vi.spyOn(backend, 'listConsentHistory').mockRejectedValue(new Error('boom'));
    await list.getState().setKind('mcp_approval');
    expect(list.getState()).toMatchObject({ status: 'error', entries: [], nextCursor: null });
  });

  it('finding 2: events of an earlier download do not claim a new download', async () => {
    let reply: (value: never) => void = () => undefined;
    const { backend, emit } = wired({
      installBrowser: () => new Promise((resolve) => (reply = resolve as never)),
    });
    const store = createProvisioningStore(backend);
    const started = store.getState().startDownload();
    emit(progress('old', 'downloading', 5_000_000));
    emit(progress('new', 'downloading', 10));
    expect(store.getState().download.downloadId).toBeNull();
    reply({ ok: true, downloadId: 'new', alreadyInstalled: false } as never);
    await started;
    expect(store.getState().download).toMatchObject({ downloadId: 'new', bytes: 10 });
    emit(progress('old', 'downloading', 9_000_000));
    expect(store.getState().download.bytes).toBe(10);
  });

  it('finding 3: a failed first status is retried with a bounded backoff', () => {
    expect(statusRetryDelay(0)).toBe(1000);
    expect(statusRetryDelay(3)).toBe(8000);
    expect(statusRetryDelay(5)).toBeNull();
  });

  it('finding 4: a rejected cancel shows a message and clears the busy flag', async () => {
    const { backend, emit } = wired({
      installBrowser: () =>
        Promise.resolve({ ok: true, downloadId: 'd1', alreadyInstalled: false } as never),
      cancelBrowser: () => Promise.reject(new Error('engine gone')),
    });
    const store = createProvisioningStore(backend);
    await store.getState().startDownload();
    emit(progress('d1', 'downloading', 1));
    const cancelling = store.getState().cancelDownload();
    expect(store.getState().cancelling).toBe(true);
    await cancelling;
    expect(store.getState().cancelling).toBe(false);
    expect(store.getState().download).toMatchObject({
      phase: 'downloading',
      message: 'engine gone',
    });
    const html = renderToStaticMarkup(<FirstRunView state={store.getState()} />);
    expect(html).toContain('engine gone');
  });

  it('finding 5: done without an installed browser is not ready and ends failed', async () => {
    const { backend, emit } = wired({
      installBrowser: () =>
        Promise.resolve({ ok: true, downloadId: 'd1', alreadyInstalled: false } as never),
    });
    const missing = await createDemoSystemBackend({ browser: 'missing' }).provisioningStatus();
    vi.spyOn(backend, 'provisioningStatus').mockResolvedValue(missing);
    const store = createProvisioningStore(backend);
    await store.getState().startDownload();
    emit(progress('d1', 'done', 100));
    await vi.waitFor(() => {
      expect(store.getState().download.phase).toBe('failed');
    });
    const { status, download } = store.getState();
    expect(browserCardState(status, { ...download, phase: 'done' })).not.toBe('done');
  });

  it('finding 6: arrow keys switch the launch radios and only the checked one is a tab stop', () => {
    expect(radioKeyTarget('ArrowRight', false)).toBe(1);
    expect(radioKeyTarget('ArrowLeft', true)).toBe(0);
    expect(radioKeyTarget('a', true)).toBeNull();
    const html = renderToStaticMarkup(
      <LaunchSwitch
        attach={false}
        url=""
        onManaged={() => undefined}
        onAttach={() => undefined}
        onUrl={() => undefined}
      />,
    );
    expect(html.match(/tabindex="-1"/g)).toHaveLength(1);
  });

  it('finding 6: the share toast live region exists while empty', () => {
    expect(renderToStaticMarkup(<ShareReportHost />)).toContain('role="status"');
  });
});
