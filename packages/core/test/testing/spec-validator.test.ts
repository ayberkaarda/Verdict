import type { LlmTestSpec, TestSpec } from '@verdict/shared';
import { describe, expect, it } from 'vitest';
import { SpecRejectionReason, SpecValidator } from '../../src/testing/index.js';

const candidate: LlmTestSpec = {
  slug: 'read-order-summary',
  title: 'Read the latest order summary',
  category: 'navigation',
  priority: 'p1',
  requiresAuth: false,
  steps: [{ action: 'goto', path: '/orders/42' }],
};

const kept: TestSpec = {
  ...candidate,
  slug: 'kept-order-report',
  title: 'Open latest order report',
  origin: 'smoke',
  steps: [
    { path: '/orders/7', action: 'goto' },
    { max: 299, action: 'expect_document_status', min: 200 },
  ],
};

const inventory = {
  routes: [
    { path: '/orders/:id' },
    { path: '/products/[id]' },
    { path: '/docs/[...parts]' },
    { path: '/archive/**' },
  ],
  pages: [{ requestedUrl: 'http://localhost:3000/search?q=boots#results' }],
};

describe('SpecValidator', () => {
  it('accepts discovered routes and crawled pages and sets its own origin', () => {
    const validator = new SpecValidator(inventory);
    const steps = [
      ...candidate.steps,
      { action: 'goto', path: '/products/p-1' },
      { action: 'goto', path: '/docs/getting/started' },
      { action: 'goto', path: '/archive' },
      { action: 'goto', path: '/search?q=boots#other-fragment' },
    ];
    expect(validator.validate({ ...candidate, steps, origin: 'smoke' })).toEqual({
      accepted: true,
      spec: { ...candidate, steps, origin: 'llm' },
    });
  });

  it('rejects invalid schema input and internal-only steps', () => {
    const validator = new SpecValidator(inventory);
    const rejection = { accepted: false, reason: SpecRejectionReason.InvalidSchema };
    expect(validator.validate(null)).toEqual(rejection);
    expect(
      validator.validate({
        ...candidate,
        steps: [{ action: 'api_get', path: '/orders/42', expectStatus: 200 }],
      }),
    ).toEqual(rejection);
  });

  it('requires every goto to be known and does not reserve rejected slugs', () => {
    const validator = new SpecValidator(inventory);
    expect(
      validator.validate({
        ...candidate,
        steps: [...candidate.steps, { action: 'goto', path: '/missing' }],
      }),
    ).toEqual({ accepted: false, reason: SpecRejectionReason.UnknownRoute });
    expect(validator.validate(candidate)).toMatchObject({ accepted: true });
  });

  it('rejects slugs of kept and newly accepted specs', () => {
    const validator = new SpecValidator({ ...inventory, existingSpecs: [kept] });
    const rejection = { accepted: false, reason: SpecRejectionReason.DuplicateSlug };
    expect(validator.validate({ ...candidate, slug: kept.slug })).toEqual(rejection);
    expect(validator.validate(candidate)).toMatchObject({ accepted: true });
    expect(validator.validate(candidate)).toEqual(rejection);
  });

  it('deduplicates equivalent steps across defaults, field order, and URL normalization', () => {
    const validator = new SpecValidator({ ...inventory, existingSpecs: [kept] });
    expect(
      validator.validate({
        ...candidate,
        steps: [{ action: 'goto', path: '/orders/./7' }, { action: 'expect_document_status' }],
      }),
    ).toEqual({ accepted: false, reason: SpecRejectionReason.DuplicateSteps });
  });

  it('rejects title similarity at 0.8 and accepts it below 0.8', () => {
    const validator = new SpecValidator({ ...inventory, existingSpecs: [kept] });
    const similar = validator.validate({ ...candidate, title: 'ORDER report: open latest, again' });
    expect(similar).toEqual({ accepted: false, reason: SpecRejectionReason.DuplicateTitle });
    const distinct = validator.validate({ ...candidate, title: 'Open latest order receipt' });
    expect(distinct).toMatchObject({ accepted: true });
  });

  it('enforces the configurable cap and the schema hard cap', () => {
    const validator = new SpecValidator({ ...inventory, maxSteps: 1 });
    const rejection = { accepted: false, reason: SpecRejectionReason.TooManySteps };
    const steps = [...candidate.steps, { action: 'expect_document_status' }];
    expect(validator.validate({ ...candidate, steps })).toEqual(rejection);
    expect(validator.validate(candidate)).toMatchObject({ accepted: true });

    const uncapped = new SpecValidator(inventory);
    const tooManySteps = Array.from({ length: 21 }, () => ({ action: 'goto', path: '/orders/42' }));
    expect(uncapped.validate({ ...candidate, steps: tooManySteps })).toEqual(rejection);
  });
});
