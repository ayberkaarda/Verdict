import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TrustHistoryTable, TrustHistoryView } from '../src/components/TrustHistoryPanel';
import { createDemoSystemBackend, demoConsentHistory } from '../src/dev/demo-system';
import type { ConsentHistoryEntry, SystemBackend } from '../src/engine/system-backend';
import {
  appendPage,
  createConsentHistoryList,
  decisionView,
  groupByDay,
  historySummary,
  targetOf,
  whereOf,
} from '../src/ui/consent-history';

const NOW = new Date(2026, 11, 8, 15, 0, 0).getTime();
const HISTORY = demoConsentHistory(NOW);

const byId = (id: string): ConsentHistoryEntry => {
  const entry = HISTORY.find((item) => item.id === id);
  if (entry === undefined) throw new Error(`no ${id}`);
  return entry;
};

describe('trust and consent history list', () => {
  it('pages through every entry with the engine cursor, then knows the counts', async () => {
    const backend = createDemoSystemBackend({ history: HISTORY });
    const list = createConsentHistoryList(backend, 4);
    await list.getState().reload();
    let state = list.getState();
    expect(state.entries.map((entry) => entry.id)).toEqual(['ch-15', 'ch-14', 'ch-13', 'ch-12']);
    expect(state.nextCursor).toBe(`${String(byId('ch-12').at)}:ch-12`);
    expect(state.counts).toBeNull();
    expect(historySummary(state)).toBe('4 entries shown · more below');

    while (list.getState().nextCursor !== null) {
      await list.getState().loadMore();
    }
    state = list.getState();
    expect(state.entries).toHaveLength(15);
    expect(new Set(state.entries.map((entry) => entry.id)).size).toBe(15);
    expect(state.counts).toMatchObject({ all: 15, workspace_trust: 6, mcp_approval: 2 });
    expect(historySummary(state)).toMatch(/^15 entries since /);
  });

  it('filters by kind through the engine', async () => {
    const backend = createDemoSystemBackend({ history: HISTORY });
    const list = createConsentHistoryList(backend);
    await list.getState().reload();
    await list.getState().setKind('mcp_approval');
    const state = list.getState();
    expect(state.kind).toBe('mcp_approval');
    expect(state.entries.map((entry) => entry.kind)).toEqual(['mcp_approval', 'mcp_approval']);
    expect(historySummary(state)).toBe('2 of 15 entries');
  });

  it('drops the reply for a filter that is no longer chosen', async () => {
    const pending: ((page: { entries: ConsentHistoryEntry[]; nextCursor: null }) => void)[] = [];
    const backend: SystemBackend = {
      ...createDemoSystemBackend(),
      listConsentHistory: () =>
        new Promise((resolve) => {
          pending.push(resolve);
        }),
    };
    const list = createConsentHistoryList(backend);
    const first = list.getState().setKind('cloud_consent');
    const second = list.getState().setKind('probe_authorisation');
    pending[1]?.({ entries: [byId('ch-15')], nextCursor: null });
    await second;
    pending[0]?.({ entries: [byId('ch-13')], nextCursor: null });
    await first;
    expect(list.getState().kind).toBe('probe_authorisation');
    expect(list.getState().entries.map((entry) => entry.id)).toEqual(['ch-15']);
  });

  it('never lists an entry twice across a page boundary', () => {
    const page = [byId('ch-15'), byId('ch-14')];
    expect(appendPage(page, [byId('ch-14'), byId('ch-13')]).map((entry) => entry.id)).toEqual([
      'ch-15',
      'ch-14',
      'ch-13',
    ]);
  });
});

describe('trust and consent rows', () => {
  it('names each decision in the words of its kind', () => {
    expect(decisionView(byId('ch-15')).label).toBe('Authorised · 1 run');
    expect(decisionView(byId('ch-14')).label).toBe('Approved');
    expect(decisionView(byId('ch-13'))).toMatchObject({ label: 'Revoked', outlined: true });
    expect(decisionView(byId('ch-12')).label).toBe('Declined');
    expect(decisionView(byId('ch-11')).label).toBe('Allowed');
    expect(decisionView(byId('ch-7')).label).toBe('Granted');
  });

  it('shows the registry as an audit target and where each decision was made', () => {
    expect(targetOf(byId('ch-11'))).toBe('https://registry.npmjs.org');
    expect(whereOf(byId('ch-11'))).toBe('Run #44 · northwind-shop');
    expect(targetOf(byId('ch-14'))).toBe('D:\\work\\northwind-shop');
    expect(whereOf(byId('ch-14'))).toBe('MCP · managed launch');
    expect(whereOf(byId('ch-7'))).toBe('–');
  });

  it('groups by local day, newest first, and renders a read-only table', () => {
    const groups = groupByDay(HISTORY, NOW);
    expect(groups.map((group) => group.day).slice(0, 2)).toEqual(['Today', 'Yesterday']);
    expect(groups.reduce((sum, group) => sum + group.rows.length, 0)).toBe(15);
    const html = renderToStaticMarkup(<TrustHistoryTable groups={groups} />);
    expect(html).toContain('role="table"');
    expect(html).toContain('Authorised · 1 run');
    expect(html).not.toMatch(/>(Delete|Edit|Remove)</);
  });
});

describe('trust and consent empty states', () => {
  it('explains an empty history', async () => {
    const list = createConsentHistoryList(createDemoSystemBackend({ history: 'empty' }));
    await list.getState().reload();
    const html = renderToStaticMarkup(
      <TrustHistoryView state={list.getState()} now={NOW} titleId="t" />,
    );
    expect(html).toContain('No trust or consent decisions yet');
    expect(html).not.toContain('Show all kinds');
    expect(html).toContain('Read-only');
  });

  it('offers all kinds when one kind has no entries', async () => {
    const onlyTrust = HISTORY.filter((entry) => entry.kind === 'workspace_trust');
    const list = createConsentHistoryList(createDemoSystemBackend({ history: onlyTrust }));
    await list.getState().reload();
    await list.getState().setKind('probe_authorisation');
    const html = renderToStaticMarkup(
      <TrustHistoryView state={list.getState()} now={NOW} titleId="t" />,
    );
    expect(html).toContain('No entries of this kind yet');
    expect(html).toContain('Show all kinds');
    expect(html).toContain('aria-pressed="true"');
  });
});
