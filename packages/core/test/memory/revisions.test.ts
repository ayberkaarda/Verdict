import { afterEach, describe, expect, it } from 'vitest';
import type { Locator } from '@verdict/shared';
import {
  HealNotPendingError,
  runSpecResults,
  StaleHealError,
  type HealedStep,
} from '../../src/memory/index.js';
import { harness, loginButton, makeSpec, result, type Harness } from './helpers.js';

let h: Harness;

afterEach(() => {
  h.close();
});

const renamed: Locator = { by: 'testid', id: 'login-submit' };
const healedClick: HealedStep = {
  stepIndex: 2,
  oldLocator: loginButton,
  newLocator: renamed,
  matched: ['testId'],
};

function revisionOfResult(resultId: string): string {
  const row = h.db.sqlite
    .prepare('select spec_revision_id from test_results where id = ?')
    .get(resultId) as { spec_revision_id: string };
  return row.spec_revision_id;
}

describe('SpecStore revisions', () => {
  it('creates numbered immutable revisions and moves the current one', () => {
    h = harness();
    const run = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run);
    const specId = h.specIdOf('login-works');
    const edited = makeSpec('login-works', { title: 'Login works again' });
    const rev2 = h.store.newRevision(specId, edited, 'edit', run);
    expect(rev2).toMatchObject({ specId, revision: 2, reason: 'edited', createdRunId: run });
    expect(h.store.spec(specId)).toMatchObject({ currentRevisionId: rev2.id, healedCount: 0 });
    expect(h.store.revision(rev1).spec.title).toBe('Spec login-works');
    expect(h.store.revisions(specId).map((r) => r.revision)).toEqual([1, 2]);
  });

  it('refuses a revision that changes slug or origin', () => {
    h = harness();
    const run = h.newRun();
    h.addSpec(makeSpec('login-works'), run);
    const specId = h.specIdOf('login-works');
    expect(() => h.store.newRevision(specId, makeSpec('other-slug'), 'edit')).toThrow(/slug/);
    expect(() =>
      h.store.newRevision(specId, makeSpec('login-works', { origin: 'adaptive' }), 'edit'),
    ).toThrow(/origin/);
  });

  it('refuses SQL updates of revision content but lets a run deletion clear created_run_id', () => {
    h = harness();
    const run = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run);
    expect(() =>
      h.db.sqlite.prepare("update spec_revisions set spec_json = '{}' where id = ?").run(rev1),
    ).toThrow(/immutable/);
    expect(() =>
      h.db.sqlite.prepare('update spec_revisions set revision = 7 where id = ?').run(rev1),
    ).toThrow(/immutable/);
    const other = h.newRun();
    const rev2 = h.store.newRevision(
      h.specIdOf('login-works'),
      makeSpec('login-works'),
      'edit',
      other,
    );
    h.db.sqlite.prepare('delete from runs where id = ?').run(other);
    expect(h.store.revision(rev2.id).createdRunId).toBeNull();
  });
});

describe('SpecStore heals', () => {
  it('stores a heal of a kept spec as pending, and approval creates a new revision that old runs do not see', () => {
    h = harness();
    const run1 = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run1);
    const specId = h.specIdOf('login-works');
    const first = h.store.recordResult(run1, rev1, result('passed'));

    const run2 = h.newRun();
    const healed = h.store.recordResult(
      run2,
      rev1,
      result('passed', { healedSteps: [healedClick] }),
    );
    expect(healed.heal).toMatchObject({
      kind: 'pending',
      pendingHeal: { baseRevisionId: rev1, runId: run2, resultId: healed.resultId },
    });
    expect(h.store.pendingHeal(specId)?.steps).toEqual([healedClick]);
    expect(h.store.keptSpecsFor(h.projectId)[0]?.pendingHeal?.resultId).toBe(healed.resultId);
    const row = h.db.sqlite
      .prepare('select healed, heal_json from test_results where id = ?')
      .get(healed.resultId) as { healed: number; heal_json: string };
    expect(row.healed).toBe(1);
    expect(JSON.parse(row.heal_json)).toEqual({ steps: [healedClick] });
    // Until approval, the spec stays at its revision.
    expect(h.store.spec(specId).currentRevisionId).toBe(rev1);

    const rev2 = h.store.approveHeal(specId, run2);
    expect(rev2).toMatchObject({ revision: 2, reason: 'heal_approved', createdRunId: run2 });
    expect(rev2.spec.steps[2]).toEqual({ action: 'click', target: renamed });
    expect(h.store.spec(specId)).toMatchObject({
      currentRevisionId: rev2.id,
      healedCount: 1,
      pendingHeal: null,
    });

    // History after the heal: earlier runs keep the revision they executed.
    expect(revisionOfResult(first.resultId)).toBe(rev1);
    expect(revisionOfResult(healed.resultId)).toBe(rev1);
    expect(h.store.revision(rev1).spec.steps[2]).toEqual({ action: 'click', target: loginButton });

    // The next run schedules and references the new revision.
    const next = h.store.keptSpecsFor(h.projectId)[0];
    expect(next).toMatchObject({ revisionId: rev2.id, revision: 2 });
    const run3 = h.newRun();
    const third = h.store.recordResult(run3, rev2.id, result('passed'));
    const diff = h.store.diffRuns(run2, run3);
    expect(diff).toMatchObject({ fixed: [], newFailures: [], stillFailing: [], newlyFlaky: [] });
    const entry = { specId, slug: 'login-works' };
    expect(runSpecResults(h.db, run2).get(specId)).toMatchObject({
      ...entry,
      outcome: { specRevisionId: rev1, revision: 1, healed: true },
    });
    expect(runSpecResults(h.db, run3).get(specId)).toMatchObject({
      ...entry,
      outcome: { resultId: third.resultId, specRevisionId: rev2.id, revision: 2, healed: false },
    });
  });

  it('rejectHeal drops the pending heal and keeps the revision', () => {
    h = harness();
    const run1 = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run1);
    const specId = h.specIdOf('login-works');
    h.store.recordResult(run1, rev1, result('passed'));
    h.store.recordResult(h.newRun(), rev1, result('passed', { healedSteps: [healedClick] }));
    expect(h.store.rejectHeal(specId)).toBe(true);
    expect(h.store.rejectHeal(specId)).toBe(false);
    expect(h.store.spec(specId)).toMatchObject({ currentRevisionId: rev1, pendingHeal: null });
    expect(() => h.store.approveHeal(specId)).toThrow(/no pending heal/);
  });

  it('a failing result with healed steps does not create a pending heal', () => {
    h = harness();
    const run1 = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run1);
    h.store.recordResult(run1, rev1, result('passed'));
    const failed = h.store.recordResult(
      h.newRun(),
      rev1,
      result('failed', { healedSteps: [healedClick] }),
    );
    expect(failed.heal).toBeNull();
    expect(h.store.pendingHeal(h.specIdOf('login-works'))).toBeNull();
  });

  it('applies the heal of an llm spec created in the same run as a new revision directly', () => {
    h = harness();
    const run = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run);
    const specId = h.specIdOf('login-works');
    const recorded = h.store.recordResult(
      run,
      rev1,
      result('passed', { healedSteps: [healedClick] }),
    );
    expect(recorded.heal).toMatchObject({ kind: 'revision', revision: 2 });
    expect(h.store.spec(specId)).toMatchObject({ healedCount: 1, pendingHeal: null });
    expect(h.store.revision(h.store.spec(specId).currentRevisionId ?? '').reason).toBe(
      'heal_approved',
    );
    expect(revisionOfResult(recorded.resultId)).toBe(rev1);
  });

  it('a smoke spec created in the same run still needs approval', () => {
    h = harness();
    const run = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works', { origin: 'smoke' }), run);
    const recorded = h.store.recordResult(
      run,
      rev1,
      result('passed', { healedSteps: [healedClick] }),
    );
    expect(recorded.heal?.kind).toBe('pending');
  });

  it('an edit drops the pending heal; a heal made for an older revision is stale', () => {
    h = harness();
    const run1 = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run1);
    const specId = h.specIdOf('login-works');
    h.store.recordResult(run1, rev1, result('passed'));
    h.store.recordResult(h.newRun(), rev1, result('passed', { healedSteps: [healedClick] }));
    h.store.newRevision(specId, makeSpec('login-works', { title: 'Edited' }), 'edit');
    expect(h.store.pendingHeal(specId)).toBeNull();

    // A late result for the old revision reports a heal against it.
    h.store.recordResult(h.newRun(), rev1, result('passed', { healedSteps: [healedClick] }));
    expect(() => h.store.approveHeal(specId)).toThrow(StaleHealError);
  });

  it('approves or rejects only the heal the caller reviewed', () => {
    h = harness();
    const run1 = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run1);
    const specId = h.specIdOf('login-works');
    h.store.recordResult(run1, rev1, result('passed'));
    const reviewed = h.store.recordResult(
      h.newRun(),
      rev1,
      result('passed', { healedSteps: [healedClick] }),
    ).resultId;
    // Another run replaces the proposal on the same base revision before the decision.
    const other: HealedStep = { ...healedClick, newLocator: { by: 'testid', id: 'other' } };
    const newer = h.store.recordResult(
      h.newRun(),
      rev1,
      result('passed', { healedSteps: [other] }),
    ).resultId;

    const expected = { resultId: reviewed, baseRevisionId: rev1 };
    expect(() => h.store.approveHeal(specId, null, expected)).toThrow(StaleHealError);
    expect(() => h.store.rejectHeal(specId, expected)).toThrow(StaleHealError);
    expect(h.store.spec(specId).currentRevisionId).toBe(rev1);
    expect(h.store.pendingHeal(specId)?.resultId).toBe(newer);
    // A wrong base revision is stale too, even with the right result.
    expect(() =>
      h.store.approveHeal(specId, null, { resultId: newer, baseRevisionId: 'rev-elsewhere' }),
    ).toThrow(StaleHealError);
    expect(h.store.pendingHeal(specId)?.resultId).toBe(newer);

    const approved = h.store.approveHeal(specId, null, { resultId: newer, baseRevisionId: rev1 });
    expect(approved.spec.steps[2]).toEqual({ action: 'click', target: other.newLocator });
    expect(() => h.store.approveHeal(specId, null, { resultId: newer })).toThrow(
      HealNotPendingError,
    );
    expect(() => h.store.rejectHeal('no-such-spec', { resultId: newer })).toThrow(
      HealNotPendingError,
    );
  });

  it('refuses a heal whose old locator does not match the step', () => {
    h = harness();
    const run = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run);
    const wrong: HealedStep = { ...healedClick, oldLocator: { by: 'text', text: 'Nope' } };
    expect(() =>
      h.store.recordResult(run, rev1, result('passed', { healedSteps: [wrong] })),
    ).toThrow(/old locator/);
  });
});
