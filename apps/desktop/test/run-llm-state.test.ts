import type * as Shared from '@verdict/shared';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { RunEvent, RunLlmInfo, RunSummary } from '../src/engine/run-events';
import {
  type RunState,
  applyRunEvent,
  createRunState,
  llmCallsUsed,
  llmFallbackMessage,
} from '../src/engine/run-state';

function fresh(): RunState {
  return createRunState({
    runId: 'r1',
    mode: 'quick',
    target: { kind: 'managed', projectPath: 'D:\\work\\shop' },
    startedAt: 1_000,
  });
}

function apply(state: RunState, events: RunEvent[]): RunState {
  return events.reduce((acc, event, index) => applyRunEvent(acc, event, index * 10), state);
}

const PLANNER: RunLlmInfo['roles'][number] = {
  role: 'planner',
  profileId: 'ollama',
  profileLabel: 'Ollama (local)',
  model: 'qwen2.5-coder:7b',
  locality: 'local',
  cloud: false,
};

const READY: RunLlmInfo = {
  status: 'ready',
  roles: [
    PLANNER,
    {
      role: 'analyzer',
      profileId: 'anthropic',
      profileLabel: 'Anthropic',
      model: 'claude-sonnet-4-5',
      locality: 'cloud',
      cloud: true,
    },
  ],
  cloudModel: true,
  message: null,
  calls: { calibrate: 1 },
  analysisSlots: 4,
};

const UNAVAILABLE: RunLlmInfo = {
  status: 'unavailable',
  roles: [PLANNER],
  cloudModel: false,
  message: 'the planner Ollama (local) (http://localhost:11434) cannot be used',
};

function summary(llm?: RunLlmInfo): RunSummary {
  return {
    runId: 'r1',
    status: 'completed',
    partial: false,
    partialReason: null,
    mode: 'quick',
    target: { kind: 'managed', projectPath: 'D:\\work\\shop' },
    startedAt: 1_000,
    finishedAt: 61_000,
    pages: [],
    tests: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, timeout: 0 },
    score: null,
    diagnosis: [],
    error: null,
    ...(llm === undefined ? {} : { llm }),
  };
}

describe('run state: LLM', () => {
  it('mirrors the shared LLM run info', () => {
    expectTypeOf<Shared.RunLlmInfo>().toExtend<RunLlmInfo>();
  });

  it('takes roles, the cloud badge and the call counts from the planning phase event', () => {
    const state = apply(fresh(), [
      { type: 'phase', phase: 'planning', status: 'started', elapsedMs: 10, llm: READY },
      { type: 'phase', phase: 'planning', status: 'done', elapsedMs: 900 },
      { type: 'phase', phase: 'generating', status: 'started', elapsedMs: 900 },
    ]);
    expect(state.llm).toEqual(READY);
    expect(llmCallsUsed(state.llm)).toBe(1);
    expect(llmFallbackMessage(state)).toBeNull();
  });

  it('takes the final counts from the summary', () => {
    const final: RunLlmInfo = { ...READY, calls: { calibrate: 1, plan: 1, generate: 2 } };
    const state = apply(fresh(), [
      { type: 'phase', phase: 'planning', status: 'started', elapsedMs: 10, llm: READY },
      { type: 'run_finished', summary: summary(final), partial: false },
    ]);
    expect(state.llm).toEqual(final);
    expect(llmCallsUsed(state.llm)).toBe(4);
    expect(llmCallsUsed(null)).toBe(0);
  });

  it('asks whether to continue without a model while the run is live', () => {
    const live = apply(fresh(), [
      { type: 'phase', phase: 'planning', status: 'skipped', elapsedMs: 10, llm: UNAVAILABLE },
    ]);
    expect(live.llm?.status).toBe('unavailable');
    expect(llmFallbackMessage(live)).toBe(UNAVAILABLE.message);

    const finished = applyRunEvent(
      live,
      { type: 'run_finished', summary: summary(UNAVAILABLE), partial: false },
      20,
    );
    expect(llmFallbackMessage(finished)).toBeNull();
  });

  it('does not ask when no model is configured', () => {
    const state = apply(fresh(), [
      {
        type: 'phase',
        phase: 'planning',
        status: 'skipped',
        elapsedMs: 10,
        llm: { status: 'disabled', roles: [], cloudModel: false, message: null },
      },
    ]);
    expect(state.llm?.status).toBe('disabled');
    expect(llmFallbackMessage(state)).toBeNull();
  });
});
