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

/** Refused before anything is sent: a run is live or another start is still in flight. */
export class RunInProgressError extends Error {
  constructor() {
    super('A run is in progress. Open it or cancel it before starting another.');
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
 * decision is kept with the run and given as the answer when the run asks about that origin.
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
    const result = await backend.startRun(params);
    if (!result.ok) {
      throw new Error(result.message);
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
    followProbeDeclines(backend, runId, options.probeDeclined ?? []);
    return runId;
  } finally {
    starting = false;
  }
}

/**
 * Answers a run's probe authorisation request for exactly `origin` of `runId` (SPEC §4.6) and
 * keeps the outcome with the run. The engine's `accepted: false` means it no longer waits (the
 * question was answered, withdrawn or the run ended): recorded as "no longer pending", never as
 * an outcome the engine did not report. The only renderer call that grants or declines probes.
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
 * The engine has no start parameter for a declined origin yet, so it asks during the run: the
 * decision made before the start answers that question (once, bound to the run and origin).
 */
function followProbeDeclines(backend: RunBackend, runId: string, declined: readonly string[]) {
  if (declined.length === 0) {
    return;
  }
  const keys = new Set(declined.map(originKey));
  const answered = new Set<string>();
  let stop: () => void = () => undefined;
  const check = () => {
    const run = runStore().getState().current;
    if (run?.runId !== runId || run.status !== 'running') {
      stop();
      return;
    }
    for (const entry of run.probes?.requests ?? []) {
      const key = originKey(entry.request.origin);
      if (keys.has(key) && !answered.has(key)) {
        answered.add(key);
        void backend.answerProbeAuthorisation(runId, entry.request.origin, false).catch(() => {
          // The question stays open and is withdrawn when probing starts: still not probed.
        });
      }
    }
  };
  stop = runStore().subscribe(check);
  check();
}

function originKey(origin: string): string {
  return origin.replace(/\/+$/, '');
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
