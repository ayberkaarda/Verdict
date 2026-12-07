import { createContext, useContext } from 'react';
import { EngineCallError } from '../engine/client';
import type { RunBackend } from '../engine/run-backend';
import type { RunStartParams } from '../engine/run-events';
import { runStore } from '../engine/run-store';

export const BackendContext = createContext<RunBackend | null>(null);

export function useBackend(): RunBackend {
  const backend = useContext(BackendContext);
  if (backend === null) {
    throw new Error('No run backend installed');
  }
  return backend;
}

/** Starts a run and follows it. The start time is taken before the call, so early events fit. */
export async function startRun(backend: RunBackend, params: RunStartParams): Promise<string> {
  const requestedAt = Date.now();
  const result = await backend.startRun(params);
  if (!result.ok) {
    throw new Error(result.message);
  }
  const { runId } = result;
  // The live run shows what was started; `run_finished` replaces the target with the engine's
  // redacted display target, and only that one reaches History and storage.
  runStore().getState().begin({
    runId,
    mode: params.mode,
    target: params.target,
    startedAt: requestedAt,
    probeOrigins: params.probeOrigins,
  });
  return runId;
}

/**
 * Answers a run's "model unreachable" question (SPEC §3.5). The engine waits for it: Continue
 * keeps the run going without a model; Stop ends it as cancelled, with the reason. When the engine
 * no longer waits (the question timed out), Stop cancels the run instead.
 */
export async function answerLlmFallback(
  backend: RunBackend,
  runId: string,
  proceed: boolean,
): Promise<void> {
  const accepted = await backend.answerLlmFallback(runId, proceed);
  if (!accepted && !proceed) {
    await backend.cancelRun(runId);
  }
}

/** A one-line message for a failed engine call. */
export function errorMessage(error: unknown): string {
  if (error instanceof EngineCallError) {
    return error.failure.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}
