import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ShareReportBody } from '../src/components/ShareReportDialog';
import { DEMO_REPORTS_FOLDER, createDemoSystemBackend } from '../src/dev/demo-system';
import { type ShareState, createShareStore, fileSize, shortPath } from '../src/ui/share';

const SOURCES = import.meta.glob<string>(['../src/**/*.tsx', '../src/ui/share.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const source = (name: string): string => {
  const entry = Object.entries(SOURCES).find(([file]) => file.endsWith(name));
  if (entry === undefined) throw new Error(`no source ${name}`);
  return entry[1];
};

const FROM_RUN_VIEW = { runId: '41', runLabel: '#41', projectName: 'northwind-shop' };
const FROM_HISTORY = { runId: '38', runLabel: '#38', projectName: 'northwind-shop' };

const render = (state: ShareState): string =>
  renderToStaticMarkup(<ShareReportBody state={state} onChange={() => undefined} />);

/** Lets the shell's folder lookup (started by `openFor`) settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('share report from the run view', () => {
  it('explains, lets the shell pick a folder, builds, and announces the saved folder', async () => {
    const backend = createDemoSystemBackend();
    const shared = vi.spyOn(backend, 'shareRun');
    const store = createShareStore(() => backend, { stepMs: 1 });
    store.getState().openFor(FROM_RUN_VIEW);
    await settle();
    let state = store.getState();
    expect(state).toMatchObject({ open: true, view: 'explain', destination: null });
    const explain = render(state);
    expect(explain).toContain('Never included');
    expect(explain).toContain('[REDACTED]');
    expect(explain).toContain('No folder chosen yet');

    // With no folder remembered, the shell asks for one; the renderer never names it.
    const building = store.getState().build();
    expect(store.getState()).toMatchObject({ view: 'explain', picking: true });
    await building;
    expect(shared).toHaveBeenCalledWith('41', { chooseFolder: false });
    state = store.getState();
    expect(state.view).toBe('done');
    expect(state.picking).toBe(false);
    expect(state.destination).toBe(DEMO_REPORTS_FOLDER);
    expect(await backend.shareFolder()).toBe(DEMO_REPORTS_FOLDER);
    expect(state.result?.directory).toBe(`${DEMO_REPORTS_FOLDER}\\verdict-report-41`);
    const done = render(state);
    expect(done).toContain('report.html');
    expect(done).toContain('412 KB');
    expect(done).toContain('0 evidence files');

    store.getState().close();
    expect(store.getState()).toMatchObject({
      open: false,
      toast: { directory: `${DEMO_REPORTS_FOLDER}\\verdict-report-41`, runLabel: '#41' },
    });
  });

  it('shows the folder the shell remembers and stays open while building', async () => {
    const picker = vi.fn(() => 'E:\\elsewhere');
    const backend = createDemoSystemBackend({
      shareDelayMs: 20,
      shareFolder: 'D:\\reports',
      pickFolder: picker,
    });
    const store = createShareStore(() => backend, { stepMs: 1 });
    store.getState().openFor(FROM_RUN_VIEW);
    await settle();
    expect(store.getState().destination).toBe('D:\\reports');
    expect(render(store.getState())).toContain('D:\\reports');
    const building = store.getState().build();
    expect(store.getState().view).toBe('building');
    store.getState().close();
    expect(store.getState().open).toBe(true);
    expect(render(store.getState())).toContain('Write report.json');
    await building;
    expect(picker).not.toHaveBeenCalled();
    expect(store.getState().result?.directory).toBe('D:\\reports\\verdict-report-41');
  });

  it('asks the shell for another folder on Change', async () => {
    const backend = createDemoSystemBackend({
      shareFolder: 'D:\\reports',
      pickFolder: () => 'E:\\elsewhere',
    });
    const shared = vi.spyOn(backend, 'shareRun');
    const store = createShareStore(() => backend, { stepMs: 1 });
    store.getState().openFor(FROM_RUN_VIEW);
    await settle();
    await store.getState().chooseFolder();
    expect(shared).toHaveBeenCalledWith('41', { chooseFolder: true });
    expect(store.getState()).toMatchObject({ view: 'done', destination: 'E:\\elsewhere' });
    expect(await backend.shareFolder()).toBe('E:\\elsewhere');
  });

  it('builds nothing when the folder picker is dismissed', async () => {
    const backend = createDemoSystemBackend({ pickFolder: () => null });
    const store = createShareStore(() => backend);
    store.getState().openFor(FROM_RUN_VIEW);
    await settle();
    await store.getState().build();
    expect(store.getState()).toMatchObject({
      view: 'explain',
      destination: null,
      result: null,
      picking: false,
    });
  });

  it('never stores the folder in the renderer', () => {
    const share = source('ui/share.ts');
    expect(share).not.toMatch(/localStorage|getItem|setItem/);
  });
});

describe('share report from History', () => {
  it('builds the report of the row it was opened from', async () => {
    const backend = createDemoSystemBackend();
    const store = createShareStore(() => backend, { stepMs: 1 });
    store.getState().openFor(FROM_HISTORY);
    await store.getState().build();
    expect(store.getState().result?.directory).toBe(`${DEMO_REPORTS_FOLDER}\\verdict-report-38`);
  });

  it('says so when the run is not stored', async () => {
    const backend = createDemoSystemBackend({ storedRuns: (runId) => runId !== '38' });
    const store = createShareStore(() => backend, { stepMs: 1 });
    store.getState().openFor(FROM_HISTORY);
    await store.getState().build();
    expect(store.getState()).toMatchObject({ view: 'failed', failure: { code: 'not_found' } });
    expect(render(store.getState())).toContain('Run 38 is not stored.');
  });

  it('lets the user choose another folder after an unusable one', async () => {
    const backend = createDemoSystemBackend({ share: 'invalid_destination' });
    const shared = vi.spyOn(backend, 'shareRun');
    const store = createShareStore(() => backend, { stepMs: 1 });
    store.getState().openFor(FROM_HISTORY);
    await store.getState().build();
    expect(store.getState()).toMatchObject({
      failure: { code: 'invalid_destination' },
      destination: null,
    });
    await store.getState().chooseFolder();
    expect(shared).toHaveBeenLastCalledWith('38', { chooseFolder: true });
  });

  it('is offered on finished runs in the run view and on History rows', () => {
    const runView = source('screens/RunViewScreen.tsx');
    const history = source('screens/HistoryScreen.tsx');
    expect(runView).toContain('data-testid="share-report"');
    expect(runView).toMatch(/shareStore\(\)\s*\.getState\(\)\s*\.openFor/);
    expect(history).toContain('data-testid="history-share"');
    expect(history).toMatch(/run\.status === 'running' \? null/);
  });
});

describe('share report formatting', () => {
  it('formats sizes and shortens paths', () => {
    expect(fileSize(820)).toBe('820 B');
    expect(fileSize(412_318)).toBe('412 KB');
    expect(fileSize(1_400_000)).toBe('1.4 MB');
    expect(shortPath('C:\\Users\\me\\Documents\\Verdict reports\\verdict-report-41')).toBe(
      '…\\Verdict reports\\verdict-report-41',
    );
    expect(shortPath('/home/me/reports/verdict-report-41', 1)).toBe('…/verdict-report-41');
  });
});
