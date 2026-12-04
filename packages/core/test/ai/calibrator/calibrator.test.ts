import { describe, expect, it } from 'vitest';
import { LlmCallBudget } from '../../../src/ai/budget.js';
import {
  CALIBRATION_MAX_AGE_MS,
  calibratedMaxTests,
  Calibrator,
  DbCalibrationCache,
  estimateTokens,
  machineId,
  MemoryCalibrationCache,
  measureThroughput,
} from '../../../src/ai/calibrator.js';
import {
  BUILT_IN_PROFILES,
  ProviderGate,
  type ProviderProfile,
  type RoleAssignments,
} from '../../../src/ai/profiles/index.js';
import type { TokenUsage } from '../../../src/ai/provider.js';
import { createDatabase } from '../../../src/db/database.js';
import { FakeAdapter, type FakeInference, RecordingTransport, signal } from '../profiles/fakes.js';

const DAY = 24 * 60 * 60 * 1000;

function builtIn(id: string): ProviderProfile {
  const profile = BUILT_IN_PROFILES.find((entry) => entry.id === id);
  if (profile === undefined) throw new Error(id);
  return profile;
}

function usage(outputTokens: number | null, generationNs: number | null = null): TokenUsage {
  return { inputTokens: 5, outputTokens, generationNs };
}

describe('measureThroughput', () => {
  const base = { text: '', startedAt: 0, firstChunkAt: 100, lastChunkAt: 2100, endedAt: 2200 };

  it('uses Ollama eval_count * 1e9 / eval_duration (ns)', () => {
    expect(
      measureThroughput({ ...base, adapter: 'ollama', usage: usage(100, 2_000_000_000) }),
    ).toEqual({ tokensPerSec: 50, estimated: false, outputTokens: 100 });
  });

  it('falls back to wall time when eval_duration is zero or missing', () => {
    expect(measureThroughput({ ...base, adapter: 'ollama', usage: usage(100, 0) })).toEqual({
      tokensPerSec: 50,
      estimated: false,
      outputTokens: 100,
    });
    expect(
      measureThroughput({ ...base, adapter: 'ollama', usage: usage(100, null) })?.tokensPerSec,
    ).toBe(50);
  });

  it('divides reported output tokens by first-to-last token wall time', () => {
    expect(measureThroughput({ ...base, adapter: 'anthropic', usage: usage(300) })).toEqual({
      tokensPerSec: 150,
      estimated: false,
      outputTokens: 300,
    });
    expect(
      measureThroughput({ ...base, adapter: 'openai-compatible', usage: usage(40) })?.tokensPerSec,
    ).toBe(20);
  });

  it('estimates tokens from the text when usage is missing and marks the result', () => {
    const text = 'x'.repeat(400);
    expect(measureThroughput({ ...base, text, adapter: 'openai-compatible', usage: null })).toEqual(
      {
        tokensPerSec: 50,
        estimated: true,
        outputTokens: estimateTokens(text),
      },
    );
    expect(
      measureThroughput({ ...base, text, adapter: 'ollama', usage: usage(null, 1_000_000) })
        ?.estimated,
    ).toBe(true);
  });

  it('guards against zero elapsed time and zero tokens', () => {
    const single = { ...base, firstChunkAt: 500, lastChunkAt: 500, startedAt: 0, endedAt: 1000 };
    expect(
      measureThroughput({ ...single, adapter: 'openai-compatible', usage: usage(10) })
        ?.tokensPerSec,
    ).toBe(10);
    const instant = { text: 'abc', startedAt: 5, firstChunkAt: 5, lastChunkAt: 5, endedAt: 5 };
    expect(measureThroughput({ ...instant, adapter: 'ollama', usage: usage(10, 0) })).toBeNull();
    expect(measureThroughput({ ...base, adapter: 'anthropic', usage: usage(0) })).toBeNull();
    expect(
      measureThroughput({
        ...base,
        firstChunkAt: null,
        lastChunkAt: null,
        adapter: 'anthropic',
        usage: usage(22),
      })?.tokensPerSec,
    ).toBe(10);
  });
});

describe('calibratedMaxTests', () => {
  it('is floor(generateBudgetSec * tokensPerSec / 250), clamped to [1, maxTests]', () => {
    expect(calibratedMaxTests({ generateBudgetSec: 100, tokensPerSec: 30, maxTests: 25 })).toEqual({
      maxTests: 12,
      belowFive: false,
    });
    expect(
      calibratedMaxTests({ generateBudgetSec: 100, tokensPerSec: 500, maxTests: 25 }).maxTests,
    ).toBe(25);
    expect(
      calibratedMaxTests({ generateBudgetSec: 10, tokensPerSec: 1, maxTests: 25 }).maxTests,
    ).toBe(1);
  });

  it('allows estimates below 5 and flags them', () => {
    expect(calibratedMaxTests({ generateBudgetSec: 60, tokensPerSec: 12, maxTests: 25 })).toEqual({
      maxTests: 2,
      belowFive: true,
    });
  });
});

describe('Calibrator', () => {
  const roles: RoleAssignments = {
    planner: { profileId: 'ollama', model: 'qwen2.5-coder:7b' },
    analyzer: { profileId: 'anthropic', model: 'claude-model' },
  };

  function rig(reply: FakeInference, budgetLimit = 6) {
    const budget = new LlmCallBudget(budgetLimit);
    const transport = new RecordingTransport((call) =>
      call.method === 'GET'
        ? { json: { models: [{ id: 'qwen2.5-coder:7b', cloudBacked: false }] } }
        : { json: reply },
    );
    const profile = builtIn('ollama');
    const gate = ProviderGate.create({
      profile,
      consents: { isConsented: () => false },
      transport,
      budget,
    });
    const raw = new FakeAdapter('ollama', profile.baseUrl, gate.http);
    let clock = 0;
    raw.onChunk = () => {
      clock += 100;
    };
    let wall = 1_000_000;
    const cache = new MemoryCalibrationCache();
    const calibrator = new Calibrator({
      cache,
      machineId: 'machine-1',
      now: () => wall,
      monotonic: () => clock,
    });
    const ensure = (force = false) =>
      calibrator.ensure({
        roles,
        provider: gate.wrap(raw),
        signal: signal(),
        deadlineMs: 5000,
        idleTimeoutMs: 1000,
        force,
      });
    return {
      budget,
      transport,
      inferences: () => transport.calls.filter((call) => call.method === 'POST'),
      cache,
      calibrator,
      ensure,
      advance: (ms: number) => {
        wall += ms;
      },
    };
  }

  const ollamaReply: FakeInference = {
    chunks: ['{"numbers":', '[1,2,3]}'],
    usage: { inputTokens: 9, outputTokens: 120, generationNs: 3_000_000_000 },
  };

  it('measures the planner model once and consumes one analysis slot', async () => {
    const { budget, inferences, ensure } = rig(ollamaReply);
    const outcome = await ensure();
    expect(outcome).toMatchObject({
      status: 'measured',
      record: {
        profileId: 'ollama',
        model: 'qwen2.5-coder:7b',
        machineId: 'machine-1',
        tokensPerSec: 40,
        estimated: false,
        measuredAt: 1_000_000,
      },
      outputTokens: 120,
      usageReported: true,
    });
    expect(inferences()).toHaveLength(1);
    expect(JSON.parse(inferences()[0]?.body ?? '{}')).toMatchObject({
      model: 'qwen2.5-coder:7b',
    });
    expect(budget.debits()).toEqual([{ seq: 1, purpose: 'calibrate' }]);
    expect(budget.analysisSlots(2)).toBe(3);
  });

  it('reuses a cached calibration for 7 days without a request or a debit', async () => {
    const { budget, inferences, ensure, advance, calibrator } = rig(ollamaReply);
    await ensure();
    advance(CALIBRATION_MAX_AGE_MS - 1);
    expect(calibrator.isDue(roles)).toBe(false);
    expect((await ensure()).status).toBe('cached');
    expect(inferences()).toHaveLength(1);
    expect(budget.analysisSlots(2)).toBe(3);

    advance(1);
    expect(calibrator.isDue(roles)).toBe(true);
    expect((await ensure()).status).toBe('measured');
    expect(inferences()).toHaveLength(2);
  });

  it('recalibrates on demand', async () => {
    const { inferences, ensure } = rig(ollamaReply);
    await ensure();
    expect((await ensure(true)).status).toBe('measured');
    expect(inferences()).toHaveLength(2);
  });

  it('keeps calibrations per profile, model and machine', async () => {
    const { cache, ensure } = rig(ollamaReply);
    await ensure();
    const other = new Calibrator({ cache, machineId: 'machine-2', now: () => 1_000_000 });
    expect(other.fresh({ profileId: 'ollama', model: 'qwen2.5-coder:7b' })).toBeNull();
    const same = new Calibrator({ cache, machineId: 'machine-1', now: () => 1_000_000 });
    expect(same.fresh({ profileId: 'ollama', model: 'other-model' })).toBeNull();
    expect(same.fresh({ profileId: 'lmstudio', model: 'qwen2.5-coder:7b' })).toBeNull();
    expect(same.fresh({ profileId: 'ollama', model: 'qwen2.5-coder:7b' })?.tokensPerSec).toBe(40);
  });

  it('falls back to streamed wall time when eval_duration is zero, and estimates without usage', async () => {
    const zero = rig({
      ...ollamaReply,
      usage: { inputTokens: 1, outputTokens: 30, generationNs: 0 },
    });
    // Two chunks 100 ms apart on the fake clock: 30 tokens / 0.1 s.
    expect(await zero.ensure()).toMatchObject({
      status: 'measured',
      record: { tokensPerSec: 300 },
    });

    // 80 characters of valid calibration JSON, no usage: 20 estimated tokens / 0.1 s.
    const answer = '{"numbers":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20]}'.padEnd(80);
    const none = rig({ chunks: [answer.slice(0, 40), answer.slice(40)], usage: null });
    expect(await none.ensure()).toMatchObject({
      status: 'measured',
      record: { tokensPerSec: 200, estimated: true },
      usageReported: false,
    });
  });

  it.each([
    ['arbitrary text', { chunks: ['x'.repeat(40), 'y'.repeat(40)], usage: null }],
    [
      'arbitrary text with usage',
      {
        chunks: ['Sure! Here are the numbers.'],
        usage: { inputTokens: 1, outputTokens: 50, generationNs: 1e9 },
      },
    ],
    [
      'empty output with positive usage',
      { chunks: [], usage: { inputTokens: 1, outputTokens: 50, generationNs: 1e9 } },
    ],
    ['the wrong shape', { chunks: ['{"values":[1,2,3]}'], usage: null }],
    [
      'an empty list',
      { chunks: ['{"numbers":[]}'], usage: { inputTokens: 1, outputTokens: 5, generationNs: 1e9 } },
    ],
  ] as const)('caches nothing for %s (finding 13)', async (_name, reply) => {
    const { ensure, cache } = rig({ chunks: [...reply.chunks], usage: reply.usage });
    const outcome = await ensure();
    expect(outcome.status).toBe('failed');
    expect(
      cache.latest({ profileId: 'ollama', model: 'qwen2.5-coder:7b', machineId: 'machine-1' }),
    ).toBeNull();
  });

  it('is not sent when the budget cannot be debited', async () => {
    const { inferences, ensure, cache } = rig(ollamaReply, 0);
    const outcome = await ensure();
    expect(outcome.status).toBe('failed');
    expect(inferences()).toEqual([]);
    expect(
      cache.latest({ profileId: 'ollama', model: 'qwen2.5-coder:7b', machineId: 'machine-1' }),
    ).toBeNull();
  });

  it('does nothing without a planner role', async () => {
    const calibrator = new Calibrator({ cache: new MemoryCalibrationCache(), machineId: 'm' });
    const transport = new RecordingTransport();
    const outcome = await calibrator.ensure({
      roles: { planner: null, analyzer: roles.analyzer },
      provider: new FakeAdapter('ollama', 'http://localhost:11434', transport),
      signal: signal(),
      deadlineMs: 1,
      idleTimeoutMs: 1,
    });
    expect(outcome).toEqual({ status: 'no_planner' });
    expect(transport.calls).toEqual([]);
  });

  it('persists calibrations in the calibration table', () => {
    const db = createDatabase({ filePath: ':memory:' });
    try {
      let n = 0;
      const cache = new DbCalibrationCache(db, () => `c${String(++n)}`);
      const key = { profileId: 'ollama', model: 'm', machineId: 'x' };
      cache.save({ ...key, tokensPerSec: 10, estimated: false, measuredAt: 1 });
      cache.save({ ...key, tokensPerSec: 20, estimated: true, measuredAt: 2 });
      cache.save({ ...key, machineId: 'y', tokensPerSec: 30, estimated: false, measuredAt: 3 });
      expect(cache.latest(key)).toEqual({
        ...key,
        tokensPerSec: 20,
        estimated: true,
        measuredAt: 2,
      });
      expect(cache.latest({ ...key, model: 'none' })).toBeNull();
      const calibrator = new Calibrator({ cache, machineId: 'x', now: () => 2 + 6 * DAY });
      expect(calibrator.fresh({ profileId: 'ollama', model: 'm' })?.tokensPerSec).toBe(20);
    } finally {
      db.close();
    }
  });

  it('derives a stable machine id', () => {
    expect(machineId()).toMatch(/^[0-9a-f]{32}$/);
    expect(machineId()).toBe(machineId());
  });
});
