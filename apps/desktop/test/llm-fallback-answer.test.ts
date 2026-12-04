import { describe, expect, it } from 'vitest';
import { answerLlmFallback } from '../src/app/backend';
import { createDemoBackend } from '../src/dev/demo-backend';
import type { RunBackend } from '../src/engine/run-backend';

// The "model unreachable" dialog answers the engine's blocking question (SPEC §3.5): Continue
// without a model and Stop both go through `engine.run.llmFallback.answer`; Stop falls back to a
// plain cancel only when the engine no longer waits for the answer.

function recordingBackend(accepted: boolean): {
  backend: RunBackend;
  answers: [string, boolean][];
  cancels: string[];
} {
  const answers: [string, boolean][] = [];
  const cancels: string[] = [];
  const backend: RunBackend = {
    ...createDemoBackend(),
    answerLlmFallback(runId, proceed) {
      answers.push([runId, proceed]);
      return Promise.resolve(accepted);
    },
    cancelRun(runId) {
      cancels.push(runId);
      return Promise.resolve();
    },
  };
  return { backend, answers, cancels };
}

describe('answering the LLM fallback question', () => {
  it('continues without a model through the engine answer', async () => {
    const { backend, answers, cancels } = recordingBackend(true);
    await answerLlmFallback(backend, 'r1', true);
    expect(answers).toEqual([['r1', true]]);
    expect(cancels).toEqual([]);
  });

  it('stops the run through the engine answer, which ends it cancelled with the reason', async () => {
    const { backend, answers, cancels } = recordingBackend(true);
    await answerLlmFallback(backend, 'r1', false);
    expect(answers).toEqual([['r1', false]]);
    expect(cancels).toEqual([]);
  });

  it('cancels the run when Stop comes after the engine stopped waiting', async () => {
    const { backend, cancels } = recordingBackend(false);
    await answerLlmFallback(backend, 'r1', false);
    expect(cancels).toEqual(['r1']);
  });

  it('does nothing more for a late Continue', async () => {
    const { backend, cancels } = recordingBackend(false);
    await answerLlmFallback(backend, 'r1', true);
    expect(cancels).toEqual([]);
  });

  it('is answered by the demo backend without an engine', async () => {
    await expect(createDemoBackend().answerLlmFallback('42', true)).resolves.toBe(false);
  });
});
