import { afterEach, describe, expect, it } from 'vitest';
import { SpecStore } from '../../src/memory/index.js';
import { fingerprint, harness, makeSpec, result, type Harness } from './helpers.js';

let h: Harness;

afterEach(() => {
  h.close();
});

describe('SpecStore lifecycle: promotion to kept', () => {
  it('keeps an active spec after its first passing run (N = 1) and logs the transition', () => {
    h = harness();
    const run = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run);
    const specId = h.specIdOf('login-works');
    expect(h.store.spec(specId).status).toBe('active');

    const recorded = h.store.recordResult(run, revision, result('passed'));
    expect(recorded.statusChange).toMatchObject({
      specId,
      fromStatus: 'active',
      toStatus: 'kept',
      reason: 'passed_runs',
      runId: run,
    });
    expect(h.store.spec(specId)).toMatchObject({ status: 'kept', origin: 'llm' });
    expect(h.store.statusChanges(specId)).toEqual([recorded.statusChange]);
  });

  it('with N = 2 counts distinct runs, not results, and accepts flaky as a pass', () => {
    h = harness({ keepAfterPassedRuns: 2 });
    const run1 = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run1);
    const specId = h.specIdOf('login-works');
    expect(h.store.recordResult(run1, revision, result('passed')).statusChange).toBeNull();
    expect(h.store.recordResult(run1, revision, result('passed')).statusChange).toBeNull();
    expect(h.store.spec(specId).status).toBe('active');

    const run2 = h.newRun();
    expect(h.store.recordResult(run2, revision, result('skipped')).statusChange).toBeNull();
    const change = h.store.recordResult(run2, revision, result('flaky', { attempts: 2 }));
    expect(change.statusChange?.toStatus).toBe('kept');
  });

  it('does not keep a spec that only failed', () => {
    h = harness();
    const run = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run);
    expect(h.store.recordResult(run, revision, result('failed')).statusChange).toBeNull();
    expect(h.store.spec(h.specIdOf('login-works')).status).toBe('active');
  });
});

describe('SpecStore lifecycle: retirement', () => {
  it('retires a kept spec after K consecutive failing runs; skipped runs do not break the streak', () => {
    h = harness({ retireAfterFailedRuns: 3 });
    const run1 = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run1);
    const specId = h.specIdOf('login-works');
    h.store.recordResult(run1, revision, result('passed'));

    const outcomes = ['failed', 'skipped', 'timeout'] as const;
    for (const status of outcomes) {
      expect(h.store.recordResult(h.newRun(), revision, result(status)).statusChange).toBeNull();
    }
    expect(h.store.spec(specId).status).toBe('kept');
    const last = h.newRun();
    const change = h.store.recordResult(last, revision, result('failed')).statusChange;
    expect(change).toMatchObject({
      fromStatus: 'kept',
      toStatus: 'retired',
      reason: 'consecutive_failures',
      runId: last,
    });
    expect(h.store.keptSpecsFor(h.projectId)).toEqual([]);
  });

  it('a pass resets the failure streak', () => {
    h = harness({ retireAfterFailedRuns: 2 });
    const run1 = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run1);
    h.store.recordResult(run1, revision, result('passed'));
    h.store.recordResult(h.newRun(), revision, result('failed'));
    h.store.recordResult(h.newRun(), revision, result('passed'));
    expect(h.store.recordResult(h.newRun(), revision, result('failed')).statusChange).toBeNull();
    expect(h.store.spec(h.specIdOf('login-works')).status).toBe('kept');
  });

  it('a run with a failing and a passing result counts as passed', () => {
    h = harness({ retireAfterFailedRuns: 1 });
    const run1 = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run1);
    h.store.recordResult(run1, revision, result('passed'));
    expect(h.store.recordResult(run1, revision, result('failed')).statusChange).toBeNull();
  });

  it('retired is sticky until promoteToKept brings the spec back', () => {
    h = harness({ retireAfterFailedRuns: 1 });
    const run1 = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run1);
    const specId = h.specIdOf('login-works');
    h.store.recordResult(run1, revision, result('passed'));
    h.store.recordResult(h.newRun(), revision, result('failed'));
    expect(h.store.spec(specId).status).toBe('retired');
    expect(h.store.recordResult(h.newRun(), revision, result('passed')).statusChange).toBeNull();
    expect(h.store.spec(specId).status).toBe('retired');

    const back = h.store.promoteToKept(specId);
    expect(back).toMatchObject({ fromStatus: 'retired', toStatus: 'kept', reason: 'manual' });
    expect(h.store.promoteToKept(specId)).toBeNull();
    expect(h.store.statusChanges(specId).map((c) => [c.toStatus, c.reason])).toEqual([
      ['kept', 'passed_runs'],
      ['retired', 'consecutive_failures'],
      ['kept', 'manual'],
    ]);
  });

  it('retires specs whose route is gone and leaves the others', () => {
    h = harness();
    const run = h.newRun();
    const a = h.addSpec(makeSpec('login-works'), run);
    const b = h.addSpec(
      makeSpec('settings-open', { steps: [{ action: 'goto', path: '/settings?tab=1' }] }),
      run,
    );
    h.store.recordResult(run, a, result('passed'));
    h.store.recordResult(run, b, result('passed'));
    const seen: string[] = [];
    const changes = h.store.retireMissingRoutes(
      h.projectId,
      (path) => {
        seen.push(path);
        return path !== '/settings?tab=1';
      },
      run,
    );
    expect(seen).toEqual(['/login', '/settings?tab=1']);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      specId: h.specIdOf('settings-open'),
      toStatus: 'retired',
      reason: 'route_gone',
    });
    expect(h.store.keptSpecsFor(h.projectId).map((s) => s.slug)).toEqual(['login-works']);
    expect(h.store.retireMissingRoutes(h.projectId, () => false)).toHaveLength(1);
  });

  it('retire returns null when the spec is already retired', () => {
    h = harness();
    const run = h.newRun();
    h.addSpec(makeSpec('login-works'), run);
    const specId = h.specIdOf('login-works');
    expect(h.store.retire(specId, 'manual')?.fromStatus).toBe('active');
    expect(h.store.retire(specId, 'manual')).toBeNull();
  });

  it('rejects invalid thresholds', () => {
    h = harness();
    expect(() => new SpecStore(h.db, { keepAfterPassedRuns: 0 })).toThrow(RangeError);
    expect(() => new SpecStore(h.db, { retireAfterFailedRuns: 1.5 })).toThrow(RangeError);
  });
});

describe('SpecStore results and fingerprints', () => {
  it('stores the result and the fingerprints of a passing result per step', () => {
    h = harness();
    const run = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run);
    const { resultId } = h.store.recordResult(
      run,
      revision,
      result('flaky', { attempts: 2, durationMs: 99.6 }),
      [
        { stepIndex: 1, fingerprint: fingerprint({ role: 'textbox', label: 'Email' }) },
        { stepIndex: 2, fingerprint: fingerprint() },
      ],
    );
    const row = h.db.sqlite.prepare('select * from test_results where id = ?').get(resultId) as {
      status: string;
      attempts: number;
      duration_ms: number;
      healed: number;
    };
    expect(row).toMatchObject({ status: 'flaky', attempts: 2, duration_ms: 100, healed: 0 });
    const fps = h.db.sqlite
      .prepare(
        'select step_index, result_id, spec_revision_id from locator_fingerprints order by step_index',
      )
      .all();
    expect(fps).toEqual([
      { step_index: 1, result_id: resultId, spec_revision_id: revision },
      { step_index: 2, result_id: resultId, spec_revision_id: revision },
    ]);
    expect(h.store.fingerprintFor(revision, 2)).toEqual(fingerprint());
  });

  it('does not store fingerprints of a result that did not pass', () => {
    h = harness();
    const run = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run);
    h.store.recordResult(run, revision, result('failed'), [
      { stepIndex: 2, fingerprint: fingerprint() },
    ]);
    expect(h.store.fingerprintFor(revision, 2)).toBeNull();
  });

  it('refuses a fingerprint for a step without a locator and a run of another project', () => {
    h = harness();
    const run = h.newRun();
    const revision = h.addSpec(makeSpec('login-works'), run);
    expect(() =>
      h.store.recordResult(run, revision, result('passed'), [
        { stepIndex: 0, fingerprint: fingerprint() },
      ]),
    ).toThrow(/no locator/);
    expect(() =>
      h.store.recordResult(run, revision, result('passed'), [
        { stepIndex: 9, fingerprint: fingerprint() },
      ]),
    ).toThrow(/no locator/);
    h.runStore.createRun({
      id: 'foreign',
      projectId: null,
      target: { kind: 'attach', url: 'http://127.0.0.1:3000' },
      mode: 'quick',
      startedAt: 1,
    });
    expect(() => h.store.recordResult('foreign', revision, result('passed'))).toThrow(
      /does not belong/,
    );
    // Nothing was written by the refused calls.
    expect(h.db.sqlite.prepare('select count(*) as n from test_results').get()).toEqual({ n: 0 });
  });

  it('uses the latest fingerprint, and falls back to the predecessor only for an unchanged step', () => {
    h = harness();
    const run1 = h.newRun();
    const rev1 = h.addSpec(makeSpec('login-works'), run1);
    const specId = h.specIdOf('login-works');
    h.store.recordResult(run1, rev1, result('passed'), [
      { stepIndex: 2, fingerprint: fingerprint({ nearbyText: 'old' }) },
    ]);
    const run2 = h.newRun();
    h.store.recordResult(run2, rev1, result('passed'), [
      { stepIndex: 1, fingerprint: fingerprint({ role: 'textbox' }) },
      { stepIndex: 2, fingerprint: fingerprint({ nearbyText: 'new' }) },
    ]);
    expect(h.store.fingerprintFor(rev1, 2)?.nearbyText).toBe('new');

    const edited = makeSpec('login-works');
    edited.steps[1] = { action: 'fill', target: { by: 'label', text: 'E-mail' }, value: 'x' };
    const rev2 = h.store.newRevision(specId, edited, 'edit');
    expect(h.store.fingerprintFor(rev2.id, 2)?.nearbyText).toBe('new');
    expect(h.store.fingerprintFor(rev2.id, 1)).toBeNull();
  });
});
