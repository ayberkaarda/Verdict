import { describe, expect, it } from 'vitest';
import { createDemoHistoryBackend } from '../src/dev/demo-history';
import { DEMO_SPEC, demoHistoryRuns } from '../src/dev/demo-run';
import { safeEvidence } from '../src/engine/history-backend';
import { createRunStore } from '../src/engine/run-store';

function setup() {
  const now = Date.UTC(2026, 11, 5, 14, 32);
  const store = createRunStore({ seed: { history: demoHistoryRuns(now), projects: [] } });
  return { store, history: createDemoHistoryBackend(store) };
}

describe('demo history backend', () => {
  it('lists stored runs newest first with their counts', async () => {
    const { history } = setup();
    const { runs } = await history.listRuns();
    expect(runs.map((run) => run.id)).toEqual([
      '42',
      '41',
      '40',
      '39',
      '38',
      '37',
      '36',
      '35',
      '34',
      '33',
    ]);
    expect(runs[0]?.tests).toMatchObject({ total: 23, failed: 4, flaky: 1 });
    // #35's api did not start; #34 stopped at the deadline while probing.
    expect(runs.find((run) => run.id === '35')?.partial).toBe(true);
    expect(runs.find((run) => run.id === '34')?.partial).toBe(true);
    expect(runs.find((run) => run.id === '33')?.partial).toBe(false);
  });

  it('diffs #42 against #41: new failure, fixed, still failing, newly flaky', async () => {
    const { history } = setup();
    const result = await history.diffRuns('41', '42');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const after = await history.getRun('42');
    const title = (resultId: string | undefined) =>
      after?.results.find((entry) => entry.id === resultId)?.title;
    expect(result.diff.newFailures.map((entry) => title(entry.after?.resultId))).toEqual([
      DEMO_SPEC.guestOrder,
    ]);
    expect(result.diff.fixed.map((entry) => title(entry.after?.resultId))).toEqual([
      DEMO_SPEC.emptySearch,
    ]);
    expect(result.diff.stillFailing).toHaveLength(3);
    expect(result.diff.newlyFlaky.map((entry) => title(entry.after?.resultId))).toEqual([
      DEMO_SPEC.quantity,
    ]);
    expect(await history.diffRuns('41', 'nope')).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('returns the guest checkout bundle with a mapped location, an applying patch and a heal', async () => {
    const { history } = setup();
    const bundle = await history.getBundle('r42-gen-3');
    expect(bundle?.result.healed).toBe(true);
    expect(bundle?.failingStep?.index).toBe(8);
    expect(bundle?.locations.status).toBe('mapped');
    expect(bundle?.findings[0]).toMatchObject({ source: 'llm', patchStatus: 'applies' });
    expect(bundle?.findings[0]?.patch).toContain('+++ b/apps/api/src/orders/totals.ts');
    const unknown = await history.getBundle('r42-smoke-7');
    expect(unknown?.locations.status).toBe('unknown');
    expect(unknown?.findings[0]?.patchStatus).toBe('rejected');
    expect(unknown?.findings[0]?.patch).toBeNull();
    expect(await history.getBundle('r99-x')).toBeNull();
  });

  it('approves a heal as a new revision; the earlier run keeps the revision it executed', async () => {
    const { history } = setup();
    const heals = await history.listHeals('northwind-shop');
    const heal = heals.find((entry) => entry.title === DEMO_SPEC.guestOrder);
    expect(heal?.healId).toMatch(/^spec-[a-z0-9-]+:r42-gen-3$/);
    const decision = await history.approveHeal(heal?.healId ?? '');
    expect(decision).toMatchObject({ ok: true, revision: 4 });
    expect(await history.approveHeal(heal?.healId ?? '')).toMatchObject({
      ok: false,
      code: 'not_found',
    });
    const run42 = await history.getRun('42');
    const guest = run42?.results.find((entry) => entry.title === DEMO_SPEC.guestOrder);
    expect(guest).toMatchObject({ revision: 3, currentRevision: false, healPending: false });
    expect(
      (await history.listHeals('northwind-shop')).some((entry) => entry.healId === heal?.healId),
    ).toBe(false);
  });

  it('reads text evidence and refuses ids of another run', async () => {
    const { history } = setup();
    const log = await history.readEvidence('42', 'r42-gen-3--stderr');
    expect(
      log.ok && log.content.type === 'text' && log.content.text.split('\n').length > 2000,
    ).toBe(true);
    expect(await history.readEvidence('41', 'r42-gen-3--stderr')).toMatchObject({
      ok: false,
      code: 'not_found',
    });
  });
});

describe('evidence safety', () => {
  it('lets only clean base64 images through to a data URL', () => {
    const image = (base64: string) =>
      ({
        ok: true,
        evidenceId: 'e',
        kind: 'screenshot',
        content: { type: 'image', mimeType: 'image/png', base64, bytes: 1 },
      }) as const;
    expect(safeEvidence(image('iVBORw0KGgo=')).ok).toBe(true);
    expect(safeEvidence(image('"><script>')).ok).toBe(false);
  });
});
