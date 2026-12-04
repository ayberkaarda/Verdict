import { afterEach, describe, expect, it } from 'vitest';
import { SpecRejectionReason, SpecValidator } from '../../src/testing/index.js';
import { harness, makeSpec, result, type Harness } from './helpers.js';

let h: Harness;

afterEach(() => {
  h.close();
});

describe('SpecStore.keptSpecsFor', () => {
  it('orders kept specs by priority, then longest kept, then slug, and skips other statuses', () => {
    h = harness();
    const run1 = h.newRun();
    const keep = (slug: string, priority: 'p0' | 'p1' | 'p2', run: string): void => {
      const revision = h.addSpec(makeSpec(slug, { priority }), run);
      h.store.recordResult(run, revision, result('passed'));
    };
    keep('zeta-early', 'p1', run1);
    keep('beta-p2', 'p2', run1);
    keep('gamma-p1', 'p1', run1);
    const run2 = h.newRun();
    keep('alpha-p1-new', 'p1', run2);
    keep('omega-p0', 'p0', run2);
    h.addSpec(makeSpec('still-active', { priority: 'p0' }), run2);
    const retired = h.addSpec(makeSpec('retired-one', { priority: 'p0' }), run2);
    h.store.recordResult(run2, retired, result('passed'));
    h.store.retire(h.specIdOf('retired-one'), 'manual');

    const kept = h.store.keptSpecsFor(h.projectId);
    expect(kept.map((s) => s.slug)).toEqual([
      'omega-p0',
      'gamma-p1',
      'zeta-early',
      'alpha-p1-new',
      'beta-p2',
    ]);
    expect(kept[0]).toMatchObject({
      specId: h.specIdOf('omega-p0'),
      origin: 'llm',
      revision: 1,
      pendingHeal: null,
    });
    expect(kept[0]?.spec.priority).toBe('p0');
  });

  it('returns only the given project', () => {
    h = harness();
    const run = h.newRun();
    h.store.recordResult(run, h.addSpec(makeSpec('login-works'), run), result('passed'));
    const other = h.runStore.ensureProject('/work/other', 'other', 1).id;
    expect(h.store.keptSpecsFor(other)).toEqual([]);
    expect(h.store.keptSpecsFor(h.projectId)).toHaveLength(1);
  });

  it('seeds the generator and validator with kept identities so duplicates are rejected', () => {
    h = harness();
    const run = h.newRun();
    const spec = makeSpec('login-works', { title: 'User can sign in' });
    h.store.recordResult(run, h.addSpec(spec, run), result('passed'));
    const identities = h.store.keptIdentities(h.projectId);
    expect(identities).toEqual([{ slug: spec.slug, title: spec.title, steps: spec.steps }]);

    const validator = new SpecValidator({
      routes: [{ path: '/login' }],
      pages: [],
      existingSpecs: identities,
    });
    const llmSpec: Partial<typeof spec> = { ...spec };
    delete llmSpec.origin;
    const duplicate = validator.validate(llmSpec);
    expect(duplicate).toEqual({ accepted: false, reason: SpecRejectionReason.DuplicateSlug });
    const renamed = validator.validate({ ...llmSpec, slug: 'login-again', title: 'Other' });
    expect(renamed.accepted).toBe(false);
  });
});
