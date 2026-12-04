import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BudgetExhaustedError, LlmCallBudget, sendDebited } from '../../../src/ai/budget.js';
import {
  BUILT_IN_PROFILES,
  ProviderGate,
  type ProviderProfile,
} from '../../../src/ai/profiles/index.js';
import type { LlmPurpose } from '../../../src/ai/provider.js';
import { FakeAdapter, RecordingTransport, signal } from '../profiles/fakes.js';

function builtIn(id: string): ProviderProfile {
  const profile = BUILT_IN_PROFILES.find((entry) => entry.id === id);
  if (profile === undefined) throw new Error(id);
  return profile;
}

function request(purpose: LlmPurpose) {
  return {
    purpose,
    model: 'qwen2.5-coder:7b',
    messages: [{ role: 'user' as const, content: 'go' }],
    schemaName: `verdict_${purpose}`,
    schema: z.object({}),
    signal: signal(),
    deadlineMs: 1000,
    idleTimeoutMs: 1000,
  };
}

async function drain(stream: { chunks: AsyncIterable<unknown>; done: Promise<unknown> }) {
  const seen: unknown[] = [];
  for await (const chunk of stream.chunks) seen.push(chunk);
  return stream.done;
}

function gated(budget: LlmCallBudget, id = 'ollama') {
  const transport = new RecordingTransport();
  const profile = builtIn(id);
  const gate = ProviderGate.create({
    profile,
    consents: { isConsented: () => true },
    transport,
    budget,
  });
  const provider = gate.wrap(new FakeAdapter(profile.adapter, profile.baseUrl, gate.http));
  return { transport, provider };
}

describe('LlmCallBudget', () => {
  it('counts debits and refuses when exhausted', () => {
    const budget = new LlmCallBudget(2);
    expect(budget.tryDebit('plan')).toBe(true);
    budget.debit('generate');
    expect(budget.remaining).toBe(0);
    expect(budget.tryDebit('analyze_failure')).toBe(false);
    expect(() => {
      budget.debit('analyze_failure');
    }).toThrow(BudgetExhaustedError);
    expect(budget.used).toBe(2);
    expect(budget.debits()).toEqual([
      { seq: 1, purpose: 'plan' },
      { seq: 2, purpose: 'generate' },
    ]);
    expect(() => new LlmCallBudget(-1)).toThrow(RangeError);
    expect(() => new LlmCallBudget(1.5)).toThrow(RangeError);
  });

  it('never calls send when the debit fails', async () => {
    const budget = new LlmCallBudget(1);
    let sent = 0;
    const send = () => {
      sent += 1;
      return Promise.resolve('ok');
    };
    expect(await sendDebited(budget, 'plan', send)).toEqual({ sent: true, value: 'ok' });
    expect(await sendDebited(budget, 'generate', send)).toEqual({ sent: false });
    expect(sent).toBe(1);
  });

  it('leaves 4 analysis slots in Quick mode with a cached calibration, and 3 after calibrating', () => {
    const cached = new LlmCallBudget(6);
    expect(cached.analysisSlots(2)).toBe(4);
    const calibrated = new LlmCallBudget(6);
    calibrated.debit('calibrate');
    expect(calibrated.analysisSlots(2)).toBe(3);
    calibrated.debit('plan');
    calibrated.debit('plan'); // a parse retry
    expect(calibrated.analysisSlots(1)).toBe(2);
  });
});

describe('debit before send through the provider gate', () => {
  it('debits each inference request before it is sent and sends nothing once exhausted', async () => {
    const budget = new LlmCallBudget(2);
    const { transport, provider } = gated(budget);

    await drain(provider.streamStructured(request('plan')));
    expect(budget.debits()).toEqual([{ seq: 1, purpose: 'plan' }]);
    expect(transport.calls).toHaveLength(1);

    // A retry is a new request and is debited too.
    await drain(provider.streamStructured(request('plan')));
    expect(budget.remaining).toBe(0);
    expect(transport.calls).toHaveLength(2);

    await expect(drain(provider.streamStructured(request('generate')))).rejects.toBeInstanceOf(
      BudgetExhaustedError,
    );
    expect(transport.calls).toHaveLength(2);
  });

  it('does not count model listing or a keep-alive warm-up', async () => {
    const budget = new LlmCallBudget(1);
    const { transport, provider } = gated(budget);
    await provider.listModels(signal());
    await provider.warmUp?.('qwen2.5-coder:7b', signal());
    expect(transport.calls).toHaveLength(2);
    expect(budget.used).toBe(0);
  });

  it('debits adapter-internal fallback retries sent through the transport', async () => {
    const budget = new LlmCallBudget(6);
    const transport = new RecordingTransport();
    const profile = builtIn('openai');
    const gate = ProviderGate.create({
      profile,
      consents: { isConsented: () => true },
      transport,
      budget,
    });
    const provider = gate.wrap(new FakeAdapter('openai-compatible', profile.baseUrl, gate.http));
    await drain(provider.streamStructured(request('generate')));
    // The adapter retries once without `json_schema` after a rejection.
    await gate.http.request({
      url: 'https://api.openai.com/v1/chat/completions',
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [] }),
    });
    expect(budget.debits()).toEqual([
      { seq: 1, purpose: 'generate' },
      { seq: 2, purpose: 'generate' },
    ]);
  });

  it('does not debit a request the gate refuses', async () => {
    const budget = new LlmCallBudget(3);
    const transport = new RecordingTransport();
    const profile = builtIn('openai');
    const gate = ProviderGate.create({
      profile,
      consents: { isConsented: () => false },
      transport,
      budget,
    });
    await expect(
      gate.http.request({
        url: 'https://api.openai.com/v1/chat/completions',
        method: 'POST',
        body: '{}',
      }),
    ).rejects.toMatchObject({ code: 'consent_required' });
    expect(budget.used).toBe(0);
    expect(transport.calls).toEqual([]);
  });
});
