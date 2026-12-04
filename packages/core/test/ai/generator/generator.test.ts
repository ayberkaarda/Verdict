import { describe, expect, it } from 'vitest';
import { LlmCallBudget } from '../../../src/ai/budget.js';
import { estimateTokens } from '../../../src/ai/calibrator.js';
import { SpecGenerator, type GeneratedSpec } from '../../../src/ai/generator.js';
import type { LlmCallRecord, PlanningContext, TestPlan } from '../../../src/ai/planner.js';
import { SpecValidator } from '../../../src/testing/spec-validator.js';
import { redactor, ScriptedProvider, type ScriptedAnswer } from '../planner/fake-provider.js';

const context: PlanningContext = {
  mode: 'quick',
  maxTests: 10,
  projectName: 'demo',
  routes: ['/', '/about', '/contact'],
  pages: [],
};

const plan: TestPlan = {
  tests: [
    {
      title: 'Home',
      category: 'navigation',
      priority: 'p1',
      entryPath: '/',
      goal: 'Home works',
      requiresAuth: false,
    },
  ],
};

function spec(slug: string, title: string, path: string): string {
  return JSON.stringify({
    slug,
    title,
    category: 'navigation',
    priority: 'p1',
    requiresAuth: false,
    steps: [
      { action: 'goto', path },
      { action: 'expect_visible', target: { by: 'role', role: 'heading', name: title } },
    ],
  });
}

const A = spec('home-heading', 'Home page shows its heading', '/');
const B = spec('about-team', 'About page lists the team', '/about');
const C = spec('contact-form', 'Contact form is reachable', '/contact');
const UNKNOWN = spec('ghost-page', 'Ghost page loads', '/ghost');

/** Frames: the opening, one per element, the close. */
function frames(...elements: string[]): string[] {
  return ['{"specs":[', ...elements.map((element, i) => (i === 0 ? element : `,${element}`)), ']}'];
}

function setup(limit: number, answers: readonly ScriptedAnswer[], maxTests = 10) {
  const budget = new LlmCallBudget(limit);
  const provider = new ScriptedProvider(budget, answers);
  const records: LlmCallRecord[] = [];
  const order: string[] = [];
  const specs: GeneratedSpec[] = [];
  const fatal = new AbortController();
  let id = 0;
  const options = {
    target: { provider, profileId: 'lmstudio', model: 'qwen' },
    budget,
    redactor: redactor(),
    signal: new AbortController().signal,
    deadlineMs: () => 10_000,
    idleTimeoutMs: 2_000,
    context: { ...context, maxTests },
    plan,
    validator: new SpecValidator({ routes: context.routes.map((path) => ({ path })), pages: [] }),
    overlap: 'overlapped' as const,
    fatal: fatal.signal,
    onRecord: (record: LlmCallRecord) => records.push(record),
    onText: (_callId: string, _purpose: string, text: string) =>
      order.push(`text:${text.slice(0, 12)}`),
    onSpec: (generated: GeneratedSpec) => {
      order.push(`spec:${generated.slug}`);
      specs.push(generated);
    },
    newId: () => `call-${String((id += 1))}`,
  };
  return { budget, provider, records, order, specs, fatal, options };
}

describe('SpecGenerator', () => {
  it('hands each spec to the queue as soon as it validates', async () => {
    const { order, specs, records, options } = setup(6, [{ chunks: frames(A, B, C) }]);
    const result = await new SpecGenerator().generate(options);

    expect(result).toMatchObject({ generated: 3, accepted: 3, failure: null });
    expect(specs.map((s) => s.slug)).toEqual(['home-heading', 'about-team', 'contact-form']);
    expect(new Set(specs.map((s): string => s.origin))).toEqual(new Set(['llm']));
    // The first spec was queued before the rest of the stream arrived.
    expect(order.indexOf('spec:home-heading')).toBeLessThan(
      order.indexOf(`text:${`,${B}`.slice(0, 12)}`),
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ purpose: 'generate', parseOk: true, retryOf: null });
  });

  it('registers each spec as it validates but releases the batch only at the end in non-overlapped mode', async () => {
    const { order, options } = setup(6, [{ chunks: frames(A, B) }]);
    const deferred: boolean[] = [];
    await new SpecGenerator().generate({
      ...options,
      overlap: 'non-overlapped',
      onSpec: (generated, held) => {
        order.push(`spec:${generated.slug}`);
        deferred.push(held);
      },
      onRelease: () => order.push('release'),
    });
    const lastText = order.map((entry) => entry.startsWith('text:')).lastIndexOf(true);
    // Each acceptance is registered at once; execution waits for the release at stream end.
    expect(order.indexOf('spec:home-heading')).toBeLessThan(lastText);
    expect(order.indexOf('release')).toBeGreaterThan(lastText);
    expect(order.filter((entry) => entry.startsWith('spec:'))).toHaveLength(2);
    expect(deferred).toEqual([true, true]);
  });

  it('keeps non-overlapped acceptances registered when the run stops mid-stream', async () => {
    let release: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Opening, A, B arrive; the tail is held until the run is stopped.
    const { specs, fatal, options } = setup(6, [
      { chunks: frames(A, B, C), pauseBefore: { index: 3, wait: paused } },
    ]);
    let released = false;
    const running = new SpecGenerator().generate({
      ...options,
      signal: fatal.signal,
      overlap: 'non-overlapped',
      onSpec: (generated) => {
        specs.push(generated);
        if (specs.length === 2) {
          fatal.abort();
          release();
        }
      },
      onRelease: () => {
        released = true;
      },
    });
    await running;
    expect(specs.map((s) => s.slug)).toEqual(['home-heading', 'about-team']);
    expect(released).toBe(false);
  });

  it('records one row per debited attempt of a generate call', async () => {
    const { budget, provider, records, options } = setup(6, [
      { chunks: frames(A), extraAttempts: 2 },
    ]);
    await new SpecGenerator().generate(options);
    expect(provider.httpAttempts).toBe(3);
    expect(budget.used).toBe(3);
    expect(records).toHaveLength(3);
    expect(records.map((record) => record.parseOk)).toEqual([false, false, true]);
    expect(records[1]?.retryOf).toBe(records[0]?.id);
    expect(records[2]?.retryOf).toBe(records[1]?.id);
  });

  it('keeps the whole rendered generate prompt within the input budget for a large plan', () => {
    const tests = Array.from({ length: 200 }, (_, i) => ({
      title: `Planned test number ${String(i)} with a long descriptive title for the generator`,
      category: 'navigation' as const,
      priority: 'p1' as const,
      entryPath: `/section-${String(i)}/a/rather/long/entry/path/that/keeps/going`,
      goal: 'The page renders its main content, its navigation works, and no errors appear '.repeat(
        3,
      ),
      requiresAuth: false,
    }));
    const routes = Array.from({ length: 2_000 }, (_, i) => `/inventory-${String(i)}/item`);
    const existing = Array.from({ length: 60 }, (_, i) => ({
      slug: `existing-spec-${String(i)}`,
      title: `Existing spec ${String(i)} covering some behaviour`,
    }));
    const messages = new SpecGenerator().messages(
      { context: { ...context, routes }, plan: { tests }, maxInputTokens: 6_000 },
      redactor(),
      existing,
    );
    const total = estimateTokens(messages.map((message) => message.content).join('\n'));
    expect(total).toBeLessThanOrEqual(6_000);
  });

  it('truncates the inventory before the accepted titles', () => {
    const routes = Array.from({ length: 3_000 }, (_, i) => `/inventory-${String(i)}/item`);
    const existing = Array.from({ length: 40 }, (_, i) => ({
      slug: `existing-spec-${String(i)}`,
      title: `Existing spec ${String(i)}`,
    }));
    const messages = new SpecGenerator().messages(
      { context: { ...context, routes }, plan, maxInputTokens: 6_000 },
      redactor(),
      existing,
    );
    const user = messages[1]?.content ?? '';
    expect(
      estimateTokens(messages.map((message) => message.content).join('\n')),
    ).toBeLessThanOrEqual(6_000);
    expect(user).toContain('more omitted (context budget)');
    for (const entry of existing) expect(user).toContain(entry.slug);
  });

  it('keeps validated specs after a mid-stream failure and drops duplicates after the debited retry', async () => {
    const { budget, provider, specs, records, options } = setup(6, [
      { chunks: frames(A, B).slice(0, 3), fail: 'network' },
      { chunks: frames(A, B, C) },
    ]);
    const result = await new SpecGenerator().generate(options);

    expect(specs.map((s) => s.slug)).toEqual(['home-heading', 'about-team', 'contact-form']);
    expect(result).toMatchObject({ generated: 5, accepted: 3, failure: null });
    expect(result.rejected).toEqual({ duplicate_slug: 2 });
    expect(budget.debits().map((debit) => debit.purpose)).toEqual(['generate', 'generate']);
    expect(records.map((record) => record.parseOk)).toEqual([false, true]);
    expect(records[1]?.retryOf).toBe('call-1');
    // The retry tells the model which specs were already accepted.
    const retryPrompt = JSON.stringify(provider.sent[1]?.request.messages);
    expect(retryPrompt).toContain('home-heading');
    expect(retryPrompt).toContain('about-team');
    expect(JSON.stringify(provider.sent[0]?.request.messages)).not.toContain('home-heading');
  });

  it('sends no retry the counter cannot pay for', async () => {
    const { provider, specs, options } = setup(1, [
      { chunks: frames(A, B).slice(0, 2), fail: 'incomplete' },
      { chunks: frames(A, B, C) },
    ]);
    const result = await new SpecGenerator().generate(options);
    expect(provider.sent).toHaveLength(1);
    expect(specs).toHaveLength(1);
    expect(result.failure?.kind).toBe('stream');
  });

  it('retries an incomplete document once', async () => {
    const { provider, options } = setup(6, [{ chunks: ['{"specs":[', A] }, { chunks: frames(B) }]);
    const result = await new SpecGenerator().generate(options);
    expect(provider.sent).toHaveLength(2);
    expect(result).toMatchObject({ accepted: 2, failure: null });
  });

  it('stops the stream once the calibrated maxTests are accepted', async () => {
    const { provider, specs, records, options } = setup(6, [{ chunks: frames(A, B, C) }], 2);
    const result = await new SpecGenerator().generate(options);
    expect(specs).toHaveLength(2);
    expect(result.failure).toBeNull();
    expect(provider.sent[0]?.aborted).toBe(true);
    expect(provider.sent).toHaveLength(1);
    expect(records[0]?.parseOk).toBe(true);
  });

  it('rejects specs that go to unknown routes', async () => {
    const { specs, options } = setup(6, [{ chunks: frames(UNKNOWN, A) }]);
    const result = await new SpecGenerator().generate(options);
    expect(specs.map((s) => s.slug)).toEqual(['home-heading']);
    expect(result.rejected).toEqual({ unknown_route: 1 });
  });

  it('hands out nothing more once the run is stopped, and does not retry', async () => {
    let release: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { provider, specs, fatal, options } = setup(6, [
      { chunks: frames(A, B), pauseBefore: { index: 2, wait: paused } },
      { chunks: frames(C) },
    ]);
    const running = new SpecGenerator().generate({
      ...options,
      signal: fatal.signal,
      onSpec: (generated) => {
        specs.push(generated);
        fatal.abort();
        release();
      },
    });
    const result = await running;
    expect(specs.map((s) => s.slug)).toEqual(['home-heading']);
    expect(result.failure?.kind).toBe('aborted');
    expect(provider.sent).toHaveLength(1);
  });
});
