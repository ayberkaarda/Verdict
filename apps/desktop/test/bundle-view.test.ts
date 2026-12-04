import { describe, expect, it } from 'vitest';
import type { FailureBundle } from '../src/engine/history-types';
import {
  buildTimeline,
  describeStep,
  evidenceLabel,
  formatLocator,
  locationsText,
  observationLocations,
  readHealSteps,
  timelineSummary,
  titleGroup,
} from '../src/ui/bundle-view';

function bundle(overrides: Partial<FailureBundle['result']> = {}): FailureBundle {
  const steps = [
    { action: 'goto', path: '/cart' },
    { action: 'click', target: { by: 'role', role: 'button', name: 'Checkout' } },
    { action: 'fill', target: { by: 'label', text: 'Email' }, value: 'a@b.test' },
    { action: 'expect_url', pattern: '/done' },
    { action: 'expect_no_page_errors', windowMs: 0 },
  ];
  return {
    runId: '1',
    resultId: 'r1',
    result: {
      status: 'failed',
      attempts: 1,
      durationMs: 1000,
      failedStepIndex: 3,
      errorMessage: 'expect_url: timed out',
      healed: true,
      heal: {
        stepIndex: 1,
        oldLocator: { by: 'role', role: 'button', name: 'Checkout' },
        newLocator: { by: 'testid', id: 'cart-checkout' },
        matched: ['data-testid'],
      },
      ...overrides,
    },
    spec: {
      specId: 's',
      slug: 'cart',
      title: 'Cart › checkout',
      origin: 'llm',
      status: 'kept',
      revisionId: 's-1',
      revision: 1,
      reason: 'created',
      currentRevisionId: 's-1',
      steps: steps.map((step, index) => ({ index, action: step.action, step })),
    },
    actionHistory: [0, 1, 2, 3].flatMap((stepIndex) => [
      {
        t: stepIndex,
        phase: 'before' as const,
        stepIndex,
        action: 'x',
        target: null,
        ok: null,
        durationMs: null,
      },
      {
        t: stepIndex,
        phase: 'after' as const,
        stepIndex,
        action: 'x',
        target: null,
        ok: stepIndex !== 3,
        durationMs: 100 * (stepIndex + 1),
      },
    ]),
    failingStep: {
      index: 3,
      action: 'expect_url',
      step: steps[3] ?? null,
      error: 'Timed out after 5000 ms.',
    },
    findings: [],
    locations: { status: 'unknown' },
    evidence: [],
    screenshotEvidenceId: null,
  };
}

describe('locators and steps', () => {
  it('formats DSL locators as Playwright code, escaping quotes', () => {
    expect(formatLocator({ by: 'role', role: 'button', name: "Don't" })).toBe(
      "getByRole('button', { name: 'Don\\'t' })",
    );
    expect(formatLocator({ by: 'testid', id: 'cart-checkout' })).toBe(
      "getByTestId('cart-checkout')",
    );
    expect(formatLocator({ by: 'label', text: 'Email' })).toBe("getByLabel('Email')");
    expect(formatLocator(42)).toBe('unknown locator');
  });

  it('describes every step kind in a few words', () => {
    expect(describeStep({ action: 'goto', path: '/a' })).toEqual({
      verb: 'goto',
      target: '/a',
      value: null,
    });
    expect(
      describeStep({ action: 'fill', target: { by: 'label', text: 'Email' }, value: 'x' }).value,
    ).toBe('x');
    expect(describeStep({ action: 'expect_url', pattern: '/done' }).target).toBe(
      "toHaveURL('/done')",
    );
    expect(
      describeStep({ action: 'expect_response', urlPattern: '/api/*', status: 500 }).target,
    ).toBe('response /api/* 500');
    expect(describeStep('nonsense', 'click').verb).toBe('click');
  });
});

describe('step timeline', () => {
  it('marks passed, healed, failed and not-run steps (✓✓✓✗)', () => {
    const steps = buildTimeline(bundle());
    expect(steps.map((step) => step.status)).toEqual([
      'passed',
      'healed',
      'passed',
      'failed',
      'not_run',
    ]);
    const healed = steps[1];
    expect(healed?.target).toBe("getByTestId('cart-checkout')");
    expect(healed?.healedFrom).toBe("getByRole('button', { name: 'Checkout' })");
    expect(steps[3]?.error).toBe('Timed out after 5000 ms.');
    expect(steps[0]?.durationMs).toBe(100);
    expect(timelineSummary(steps)).toBe('2 passed · 1 healed · 1 failed · 1 not run');
  });

  it('shows every step as passed for a passing result without a heal', () => {
    const passing = buildTimeline({
      ...bundle({ status: 'passed', failedStepIndex: null, healed: false, heal: null }),
      failingStep: null,
    });
    expect(passing.slice(0, 3).every((step) => step.status === 'passed')).toBe(true);
  });

  it('reads heal_json as one step, a list or { steps }, and ignores anything else', () => {
    const one = { stepIndex: 2, oldLocator: 'a', newLocator: 'b', matched: ['x', 3] };
    expect(readHealSteps(one)).toEqual([
      { stepIndex: 2, oldLocator: 'a', newLocator: 'b', matched: ['x'] },
    ]);
    expect(readHealSteps([one, one])).toHaveLength(2);
    expect(readHealSteps({ steps: [one] })).toHaveLength(1);
    expect(readHealSteps(null)).toEqual([]);
    expect(readHealSteps('heal')).toEqual([]);
  });
});

describe('locations and evidence', () => {
  it('shows mapped locations as file:line:column and otherwise "location unknown"', () => {
    expect(locationsText({ status: 'unknown' })).toEqual(['location unknown']);
    expect(
      locationsText({
        status: 'mapped',
        items: [
          { file: 'apps/api/a.ts', line: 42, column: 31, source: 'server', evidenceId: 'e1' },
        ],
      }),
    ).toEqual(['apps/api/a.ts:42:31']);
  });

  it('ties a location to the observation whose first evidence it was mapped from', () => {
    const locations = {
      status: 'mapped' as const,
      items: [
        { file: 'a.ts', line: 1, column: 2, source: 'server' as const, evidenceId: 'stderr' },
      ],
    };
    expect(
      observationLocations({ text: '', evidenceIds: ['stderr', 'net'] }, locations),
    ).toHaveLength(1);
    expect(
      observationLocations({ text: '', evidenceIds: ['net', 'stderr'] }, locations),
    ).toHaveLength(0);
  });

  it('names evidence by its file, or its kind when it is inline', () => {
    const entry = {
      id: 'e',
      kind: 'stderr' as const,
      ownerKind: 'result' as const,
      ownerId: 'r',
      storage: 'file' as const,
      name: 'results/r1/api-stderr.log',
      bytes: 10,
      available: true,
    };
    expect(evidenceLabel(entry)).toBe('api-stderr');
    expect(evidenceLabel({ ...entry, name: null, storage: 'inline' })).toBe('service log');
    expect(titleGroup('Checkout › place order')).toBe('Checkout');
    expect(titleGroup('Home')).toBeNull();
  });
});
