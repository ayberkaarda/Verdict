import { afterEach, describe, expect, it } from 'vitest';
import { HistoryDiffSchema } from '@verdict/shared';
import { diffRuns } from '../../src/memory/index.js';
import { harness, makeSpec, result, type Harness } from './helpers.js';

let h: Harness;

afterEach(() => {
  h.close();
});

describe('diffRuns', () => {
  it('reports a seeded fix and a seeded regression between two runs', () => {
    h = harness();
    // Run 1: the checkout page has a seeded bug; login works.
    const run1 = h.newRun();
    const login = h.addSpec(makeSpec('login-works'), run1);
    const checkout = h.addSpec(makeSpec('checkout-works'), run1);
    const broken = h.addSpec(makeSpec('broken-always'), run1);
    const flaky = h.addSpec(makeSpec('search-works'), run1);
    const gone = h.addSpec(makeSpec('only-in-run-one'), run1);
    h.store.recordResult(run1, login, result('passed'));
    h.store.recordResult(run1, checkout, result('failed'));
    h.store.recordResult(run1, broken, result('timeout'));
    h.store.recordResult(run1, flaky, result('passed'));
    h.store.recordResult(run1, gone, result('passed'));

    // Run 2: the checkout bug is fixed, login regressed, search became flaky, a new spec fails.
    const run2 = h.newRun();
    const fresh = h.addSpec(makeSpec('new-and-failing'), run2);
    const newPass = h.addSpec(makeSpec('new-and-passing'), run2);
    h.store.recordResult(run2, login, result('failed'));
    h.store.recordResult(run2, checkout, result('passed'));
    h.store.recordResult(run2, broken, result('failed'));
    h.store.recordResult(run2, flaky, result('flaky', { attempts: 2 }));
    h.store.recordResult(run2, fresh, result('failed'));
    h.store.recordResult(run2, newPass, result('passed'));

    const diff = diffRuns(h.db, run1, run2);
    expect(HistoryDiffSchema.parse(diff)).toEqual(diff);
    const slugs = (list: typeof diff.fixed): string[] => list.map((e) => e.slug);
    expect(slugs(diff.fixed)).toEqual(['checkout-works']);
    expect(slugs(diff.newFailures)).toEqual(['login-works', 'new-and-failing']);
    expect(slugs(diff.stillFailing)).toEqual(['broken-always']);
    expect(slugs(diff.newlyFlaky)).toEqual(['search-works']);

    expect(diff.fixed[0]).toMatchObject({
      specId: h.specIdOf('checkout-works'),
      before: { status: 'failed', specRevisionId: checkout, revision: 1 },
      after: { status: 'passed', specRevisionId: checkout, revision: 1 },
    });
    expect(diff.newFailures[1]).toMatchObject({ before: null, after: { status: 'failed' } });
    expect(diff.stillFailing[0]?.before?.status).toBe('timeout');
  });

  it('keys specs by id, so a spec healed between runs is the same entry with two revisions', () => {
    h = harness();
    const run1 = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run1);
    h.store.recordResult(run1, rev1, result('failed'));
    const rev2 = h.store.newRevision(
      h.specIdOf('login-works'),
      makeSpec('login-works', { title: 'Fixed locator' }),
      'edit',
    );
    const run2 = h.newRun();
    h.store.recordResult(run2, rev2.id, result('passed'));
    const diff = diffRuns(h.db, run1, run2);
    expect(diff.fixed).toEqual([
      {
        specId: h.specIdOf('login-works'),
        slug: 'login-works',
        before: expect.objectContaining({ specRevisionId: rev1, revision: 1 }) as unknown,
        after: expect.objectContaining({ specRevisionId: rev2.id, revision: 2 }) as unknown,
      },
    ]);
  });

  it('takes the most severe result when a run holds several for one spec', () => {
    h = harness();
    const run1 = h.newRun();
    const rev = h.addSpec(makeSpec('login-works'), run1);
    h.store.recordResult(run1, rev, result('passed'));
    const run2 = h.newRun();
    h.store.recordResult(run2, rev, result('skipped'));
    h.store.recordResult(run2, rev, result('failed'));
    h.store.recordResult(run2, rev, result('passed'));
    expect(diffRuns(h.db, run1, run2).newFailures.map((e) => e.slug)).toEqual(['login-works']);
  });

  it('a skipped spec is neither fixed nor failing; failing after a skip is a new failure', () => {
    h = harness();
    const run1 = h.newRun();
    const rev = h.addSpec(makeSpec('login-works'), run1);
    h.store.recordResult(run1, rev, result('failed'));
    const run2 = h.newRun();
    h.store.recordResult(run2, rev, result('skipped'));
    expect(diffRuns(h.db, run1, run2)).toMatchObject({
      fixed: [],
      newFailures: [],
      stillFailing: [],
    });
    const run3 = h.newRun();
    h.store.recordResult(run3, rev, result('failed'));
    expect(diffRuns(h.db, run2, run3).newFailures).toHaveLength(1);
  });

  it('refuses unknown runs and runs of different projects', () => {
    h = harness();
    const run1 = h.newRun();
    expect(() => diffRuns(h.db, run1, 'missing')).toThrow(/Unknown run missing/);
    const other = h.runStore.ensureProject('/work/other', 'other', 1).id;
    h.runStore.createRun({
      id: 'other-run',
      projectId: other,
      target: { kind: 'managed', projectPath: '/work/other' },
      mode: 'quick',
      startedAt: 1,
    });
    expect(() => diffRuns(h.db, run1, 'other-run')).toThrow(/same project/);
    expect(diffRuns(h.db, run1, run1)).toMatchObject({ fixed: [], newFailures: [] });
  });
});
