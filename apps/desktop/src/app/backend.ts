import { createContext, useContext } from 'react';
import { EngineCallError } from '../engine/client';
import type { RunBackend } from '../engine/run-backend';
import type { RunRefusalCode, RunStartParams } from '../engine/run-events';
import { runStore } from '../engine/run-store';

export const BackendContext = createContext<RunBackend | null>(null);

export function useBackend(): RunBackend {
  const backend = useContext(BackendContext);
  if (backend === null) {
    throw new Error('No run backend installed');
  }
  return backend;
}

/** Refused before anything is sent: a run is live or another start is still in flight. */
export class RunInProgressError extends Error {
  constructor() {
    super('A run is in progress. Open it or cancel it before starting another.');
  }
}

/**
 * The engine refused to start the run; nothing was started. `code` says why, so a screen can
 * offer the way out (`node_missing`: attach mode).
 */
export class RunRefusedError extends Error {
  readonly code: RunRefusalCode;

  constructor(code: RunRefusalCode, message: string) {
    super(message);
    this.name = 'RunRefusedError';
    this.code = code;
  }
}

// One start at a time, checked and set synchronously, so a double press, the keyboard shortcut
// and the attach form cannot start overlapping runs.
let starting = false;

/** Whether a run can be started now (no live run, no start in flight). */
export function canStartRun(): boolean {
  return !starting && runStore().getState().current?.status !== 'running';
}

/**
 * Starts a run and follows it. The start time is taken before the call, so early events fit.
 * Every launch goes through here: it refuses while a run is live or another start is in flight.
 * `probeDeclined`: loopback origins the user chose "Not this run" for before the start; the
 * engine records them declined without asking, and the decision is kept with the run.
 * `params.probeOrigins` are grants: the shell confirms them in a native dialog first, and a
 * cancelled dialog rejects with `ProbeConfirmationCancelledError` (nothing started).
 */
export async function startRun(
  backend: RunBackend,
  params: RunStartParams,
  options: { probeDeclined?: readonly string[] } = {},
): Promise<string> {
  if (!canStartRun()) {
    throw new RunInProgressError();
  }
  starting = true;
  try {
    const requestedAt = Date.now();
    const result = await backend.startRun(params, {
      probeDeclined: options.probeDeclined,
    });
    if (!result.ok) {
      throw new RunRefusedError(result.code, result.message);
    }
    const { runId } = result;
    const store = runStore().getState();
    for (const origin of options.probeDeclined ?? []) {
      store.recordProbeDecision(runId, origin, 'declined');
    }
    // The live run shows what was started; `run_finished` replaces the target with the engine's
    // redacted display target, and only that one reaches History and storage.
    store.begin({
      runId,
      mode: params.mode,
      target: params.target,
      startedAt: requestedAt,
      probeOrigins: params.probeOrigins,
    });
    return runId;
  } finally {
    starting = false;
  }
}

/**
 * Answers a run's probe authorisation request for exactly `origin` of `runId` (SPEC §4.6) and
 * keeps the outcome with the run. The engine's `accepted: false` means it no longer waits (the
 * question was answered, withdrawn or the run ended): recorded as "no longer pending", never as
 * an outcome the engine did not report. The only renderer call that grants or declines probes
 * during a run: a grant is confirmed in the shell's native dialog, and a cancelled dialog rejects
 * with `ProbeConfirmationCancelledError` while the question stays open.
 */
export async function answerProbeQuestion(
  backend: RunBackend,
  runId: string,
  origin: string,
  authorise: boolean,
): Promise<boolean> {
  const accepted = await backend.answerProbeAuthorisation(runId, origin, authorise);
  runStore()
    .getState()
    .recordProbeDecision(
      runId,
      origin,
      accepted ? (authorise ? 'authorised' : 'declined') : 'no_longer_pending',
    );
  return accepted;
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
