import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ShareReportBody } from '../src/components/ShareReportDialog';
import { DEMO_REPORTS_FOLDER, createDemoSystemBackend } from '../src/dev/demo-system';
import {
  SHARE_DESTINATION_KEY,
  type ShareState,
  createShareStore,
  fileSize,
  shortPath,
} from '../src/ui/share';

const SOURCES = import.meta.glob<string>(['../src/**/*.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const source = (name: string): string => {
  const entry = Object.entries(SOURCES).find(([file]) => file.endsWith(name));
  if (entry === undefined) throw new Error(`no source ${name}`);
  return entry[1];
};

const memory = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
};

const FROM_RUN_VIEW = { runId: '41', runLabel: '#41', projectName: 'northwind-shop' };
const FROM_HISTORY = { runId: '38', runLabel: '#38', projectName: 'northwind-shop' };

const render = (state: ShareState): string =>
  renderToStaticMarkup(<ShareReportBody state={state} onChange={() => undefined} />);

describe('share report from the run view', () => {
  it('explains, asks for a folder, builds, and announces the saved folder', async () => {
    const storage = memory();
    const backend = createDemoSystemBackend();
    const store = createShareStore(() => backend, { storage, stepMs: 1 });
    store.getState().openFor(FROM_RUN_VIEW);
    let state = store.getState();
    expect(state).toMatchObject({ open: true, view: 'explain', destination: null });
    const explain = render(state);
    expect(explain).toContain('Never included');
    expect(explain).toContain('[REDACTED]');
    expect(explain).toContain('No folder chosen yet');

    // With no folder chosen yet, Build asks for one first.
    const seen: string[] = [];
    const stop = store.subscribe((next) => {
      if (seen.at(-1) !== next.view) seen.push(next.view);
    });
    await store.getState().build();
    stop();
    state = store.getState();
    expect(seen).toContain('building');
    expect(state.view).toBe('done');
    expect(state.destination).toBe(DEMO_REPORTS_FOLDER);
    expect(storage.values.get(SHARE_DESTINATION_KEY)).toBe(DEMO_REPORTS_FOLDER);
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

  it('uses the last folder next time and stays open while building', async () => {
    const backend = createDemoSystemBackend({ shareDelayMs: 20 });
    const store = createShareStore(() => backend, {
      storage: memory({ [SHARE_DESTINATION_KEY]: 'D:\\reports' }),
      stepMs: 1,
    });
    store.getState().openFor(FROM_RUN_VIEW);
    expect(store.getState().destination).toBe('D:\\reports');
    const building = store.getState().build();
    expect(store.getState().view).toBe('building');
    store.getState().close();
    expect(store.getState().open).toBe(true);
    expect(render(store.getState())).toContain('Write report.json');
    await building;
    expect(store.getState().result?.directory).toBe('D:\\reports\\verdict-report-41');
  });

  it('builds nothing when the folder picker is dismissed', async () => {
    const backend = createDemoSystemBackend({ pickFolder: () => null });
    const store = createShareStore(() => backend, { storage: memory() });
    store.getState().openFor(FROM_RUN_VIEW);
    await store.getState().build();
    expect(store.getState()).toMatchObject({ view: 'explain', destination: null, result: null });
  });
});

describe('share report from History', () => {
  it('builds the report of the row it was opened from', async () => {
    const backend = createDemoSystemBackend();
    const store = createShareStore(() => backend, { storage: memory(), stepMs: 1 });
    store.getState().openFor(FROM_HISTORY);
    await store.getState().build();
    expect(store.getState().result?.directory).toBe(`${DEMO_REPORTS_FOLDER}\\verdict-report-38`);
  });

  it('says so when the run is not stored', async () => {
    const backend = createDemoSystemBackend({ storedRuns: (runId) => runId !== '38' });
    const store = createShareStore(() => backend, { storage: memory(), stepMs: 1 });
    store.getState().openFor(FROM_HISTORY);
    await store.getState().build();
    expect(store.getState()).toMatchObject({ view: 'failed', failure: { code: 'not_found' } });
    expect(render(store.getState())).toContain('Run 38 is not stored.');
  });

  it('lets the user choose another folder after an unusable one', async () => {
    const backend = createDemoSystemBackend({ share: 'invalid_destination' });
    const store = createShareStore(() => backend, { storage: memory(), stepMs: 1 });
    store.getState().openFor(FROM_HISTORY);
    await store.getState().build();
    expect(store.getState().failure?.code).toBe('invalid_destination');
    await store.getState().chooseFolder();
    expect(store.getState()).toMatchObject({ view: 'explain', failure: null });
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
