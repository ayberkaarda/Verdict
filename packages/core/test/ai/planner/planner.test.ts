import { describe, expect, it } from 'vitest';
import { BudgetExhaustedError, LlmCallBudget } from '../../../src/ai/budget.js';
import { estimateTokens } from '../../../src/ai/calibrator.js';
import {
  classifyLlmError,
  isProviderUnavailable,
  Planner,
  projectContent,
  type LlmCallRecord,
  type PlanningContext,
} from '../../../src/ai/planner.js';
import { ProviderRefusedError } from '../../../src/ai/profiles/gate.js';
import { ProviderError } from '../../../src/ai/providers/errors.js';
import { chunked, redactor, ScriptedProvider, SECRET } from './fake-provider.js';

const PLAN = JSON.stringify({
  tests: [
    {
      title: 'Home page shows its heading',
      category: 'navigation',
      priority: 'p1',
      entryPath: '/',
      goal: 'The home page renders its heading',
      requiresAuth: false,
    },
    {
      title: 'About page lists the team',
      category: 'navigation',
      priority: 'p2',
      entryPath: '/about',
      goal: 'The about page shows team members',
      requiresAuth: false,
    },
  ],
});

const context: PlanningContext = {
  mode: 'quick',
  maxTests: 5,
  projectName: 'demo',
  routes: ['/', '/about', `/files/${SECRET}`],
  pages: [
    { url: 'http://localhost:3000/', title: `Welcome ${SECRET}`, status: 200 },
    { url: 'http://localhost:3000/about', title: 'About', status: 200 },
  ],
};

function setup(limit: number, answers: ConstructorParameters<typeof ScriptedProvider>[1]) {
  const budget = new LlmCallBudget(limit);
  const provider = new ScriptedProvider(budget, answers);
  const records: LlmCallRecord[] = [];
  const texts: string[] = [];
  let id = 0;
  const options = {
    target: { provider, profileId: 'lmstudio', model: 'qwen' },
    budget,
    redactor: redactor(),
    signal: new AbortController().signal,
    deadlineMs: () => 10_000,
    idleTimeoutMs: 2_000,
    context,
    onRecord: (record: LlmCallRecord) => records.push(record),
    onText: (_callId: string, _purpose: string, text: string) => texts.push(text),
    newId: () => `call-${String((id += 1))}`,
  };
  return { budget, provider, records, texts, options };
}

describe('Planner', () => {
  it('returns a Zod-validated plan and records the call', async () => {
    const { provider, records, texts, options } = setup(6, [{ chunks: chunked(PLAN) }]);
    const planner = new Planner();
    const outcome = await planner.plan(options);

    expect(outcome.ok).toBe(true);
    if (outcome.ok)
      expect(outcome.plan.tests.map((test) => test.entryPath)).toEqual(['/', '/about']);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: 'call-1',
      purpose: 'plan',
      profileId: 'lmstudio',
      model: 'qwen',
      promptHash: planner.promptHash,
      inputTokens: 100,
      outputTokens: 50,
      usageReported: true,
      parseOk: true,
      retryOf: null,
    });
    expect(texts.join('')).toBe(PLAN);
    const request = provider.sent[0]?.request;
    expect(request).toMatchObject({ purpose: 'plan', schemaName: 'verdict_plan', model: 'qwen' });
  });

  it('redacts the payload before it leaves the process', async () => {
    const { provider, options } = setup(6, [{ chunks: [PLAN] }]);
    await new Planner().plan(options);
    const body = JSON.stringify(provider.sent[0]?.request.messages);
    expect(body).not.toContain(SECRET);
    expect(body).toContain('[REDACTED');
    expect(body).toContain('/about');
  });

  it('retries a parse failure once with a debited call, then succeeds', async () => {
    const { budget, records, options } = setup(6, [
      { chunks: ['{"tests": [ nope'] },
      { chunks: [PLAN] },
    ]);
    const outcome = await new Planner().plan({ ...options, reserveAfter: 1 });
    expect(outcome.ok).toBe(true);
    expect(budget.debits().map((debit) => debit.purpose)).toEqual(['plan', 'plan']);
    expect(records.map((record) => record.parseOk)).toEqual([false, true]);
    expect(records[1]?.retryOf).toBe(records[0]?.id);
  });

  it('falls back after the one retry also fails to parse', async () => {
    const { provider, options } = setup(6, [
      { chunks: ['{"tests": 1}'] },
      { chunks: ['{"tests": [{"title": 3}]}'] },
      { chunks: [PLAN] },
    ]);
    const outcome = await new Planner().plan(options);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure.kind).toBe('parse');
    expect(provider.sent).toHaveLength(2);
  });

  it('does not retry into the call reserved for generation', async () => {
    const { provider, options } = setup(2, [{ chunks: ['oops'] }, { chunks: [PLAN] }]);
    const outcome = await new Planner().plan({ ...options, reserveAfter: 1 });
    expect(outcome.ok).toBe(false);
    expect(provider.sent).toHaveLength(1);
  });

  it('sends nothing when the counter is exhausted', async () => {
    const { provider, records, options } = setup(0, [{ chunks: [PLAN] }]);
    const outcome = await new Planner().plan(options);
    expect(outcome).toMatchObject({ ok: false, failure: { kind: 'budget' } });
    expect(provider.sent).toHaveLength(0);
    expect(records).toHaveLength(0);
  });

  it('does not retry a provider failure', async () => {
    const { provider, options } = setup(6, [{ chunks: [], fail: 'network' }, { chunks: [PLAN] }]);
    const outcome = await new Planner().plan(options);
    expect(outcome).toMatchObject({ ok: false, failure: { kind: 'unreachable' } });
    expect(provider.sent).toHaveLength(1);
  });

  it('caps the plan at the calibrated maxTests', async () => {
    const { options } = setup(6, [{ chunks: [PLAN] }]);
    const outcome = await new Planner().plan({ ...options, context: { ...context, maxTests: 1 } });
    expect(outcome.ok && outcome.plan.tests).toHaveLength(1);
  });
});

describe('Planner: accounting and context budget', () => {
  it('records one ai_runs row per debited attempt, linked as retries', async () => {
    // The adapter retried inside one call (for example a structured-output fallback): two debits.
    const { budget, provider, records, options } = setup(6, [{ chunks: [PLAN], extraAttempts: 1 }]);
    const outcome = await new Planner().plan(options);
    expect(outcome.ok).toBe(true);
    expect(provider.httpAttempts).toBe(2);
    expect(budget.used).toBe(2);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ purpose: 'plan', parseOk: false, retryOf: null });
    expect(records[1]).toMatchObject({ purpose: 'plan', parseOk: true });
    expect(records[1]?.retryOf).toBe(records[0]?.id);
    expect(new Set(records.map((record) => record.id)).size).toBe(2);
  });

  it('keeps the whole rendered plan prompt within the input budget', () => {
    const routes = Array.from(
      { length: 3_000 },
      (_, i) => `/section-${String(i)}/${'long-segment-'.repeat(8)}`,
    );
    const pages = routes.slice(0, 500).map((path) => ({
      url: `http://localhost:3000${path}`,
      title: 'A fairly long page title that takes up room in the inventory',
      status: 200,
    }));
    const messages = new Planner().messages({ ...context, routes, pages }, redactor(), 1_500);
    const total = estimateTokens(messages.map((message) => message.content).join('\n'));
    expect(total).toBeLessThanOrEqual(1_500);
    expect(messages[1]?.content).toContain('more omitted (context budget)');
  });
});

describe('projectContent', () => {
  it('redacts as a whole and then fits the context budget', () => {
    const routes = Array.from({ length: 400 }, (_, i) => `/section-${String(i)}/item`);
    const text = projectContent(
      { ...context, routes: [...routes, `/x/${SECRET}`] },
      redactor(),
      300,
    );
    expect(text).not.toContain(SECRET);
    expect(text).toContain('more omitted (context budget)');
    expect(estimateTokens(text)).toBeLessThanOrEqual(330);
    expect(text).toContain('/section-0/item');
  });
});

describe('classifyLlmError', () => {
  it('sees through the provider error to the gate refusal or budget', () => {
    const budget = new ProviderError('network', 'x', null, {
      cause: new BudgetExhaustedError('plan', 6),
    });
    expect(classifyLlmError(budget).kind).toBe('budget');
    const refused = new ProviderError('network', 'x', null, {
      cause: new ProviderRefusedError('consent_required', 'consent', 'https://a.example:443'),
    });
    expect(classifyLlmError(refused).kind).toBe('refused');
    expect(classifyLlmError(new ProviderError('network', 'ECONNREFUSED')).kind).toBe('unreachable');
    expect(
      isProviderUnavailable(
        classifyLlmError(
          new ProviderError('http_status', 'The provider answered 401: bad key', 401),
        ),
      ),
    ).toBe(true);
    expect(
      isProviderUnavailable(
        classifyLlmError(new ProviderError('http_status', 'The provider answered 500', 500)),
      ),
    ).toBe(false);
  });
});
