import type { ProbeRequestEntry } from '../engine/run-state';
import type { ProbeDecision } from '../engine/run-store';

/**
 * The view side of a run's in-run probe authorisation requests (SPEC §4.6). How each question
 * ended is kept with the run in the store (`RunStoreState.probeDecisions`), so a remounted Run
 * View never asks again or reports a different outcome. Here: the answer in flight and its error,
 * bound to the request's identity (run id and origin), so a late reply cannot touch another one.
 */
export interface ProbeAnswerState {
  busy: { key: string; kind: 'authorise' | 'decline' } | null;
  error: { key: string; message: string } | null;
}

export const initialProbeAnswers: ProbeAnswerState = { busy: null, error: null };

export type ProbeDecisions = Readonly<Record<string, ProbeDecision>> | undefined;

export function originKey(origin: string): string {
  return origin.replace(/\/+$/, '');
}

/** The identity of a request: run and origin (the engine keys pending questions the same way). */
export function probeKey(runId: string, origin: string): string {
  return `${runId}\n${originKey(origin)}`;
}

/** Starts an answer; `null` while another is in flight or the question was already decided. */
export function beginProbeAnswer(
  state: ProbeAnswerState,
  key: string,
  kind: 'authorise' | 'decline',
  decided: boolean,
): ProbeAnswerState | null {
  if (state.busy !== null || decided) {
    return null;
  }
  return { busy: { key, kind }, error: null };
}

/** The reply for `key`; a reply for a question no longer in flight changes nothing. */
export function settleProbeAnswer(
  state: ProbeAnswerState,
  key: string,
  outcome: { done: true } | { error: string },
): ProbeAnswerState {
  if (state.busy?.key !== key) {
    return state;
  }
  return 'error' in outcome
    ? { busy: null, error: { key, message: outcome.error } }
    : { busy: null, error: null };
}

/** The question to show: the oldest one of the run without a decision. */
export function openProbeRequest(
  entries: readonly ProbeRequestEntry[],
  decisions: ProbeDecisions,
): ProbeRequestEntry | null {
  return (
    entries.find((entry) => decisions?.[originKey(entry.request.origin)] === undefined) ?? null
  );
}

/** The decisions to show as result cards, in the order the questions arrived. */
export function decidedResults(
  entries: readonly ProbeRequestEntry[],
  decisions: ProbeDecisions,
): { origin: string; outcome: ProbeDecision }[] {
  return entries.flatMap((entry) => {
    const outcome = decisions?.[originKey(entry.request.origin)];
    return outcome === undefined ? [] : [{ origin: entry.request.origin, outcome }];
  });
}

/**
 * Whether a pre-run answer may start a run: only from the prompt that is open now, not busy, and
 * with the identity the clicked dialog showed (a dialog fading out, or an older one, starts
 * nothing).
 */
export function acceptsPromptAnswer(
  current: { id: number; open: boolean; busy: unknown } | null,
  id: number,
): boolean {
  return current !== null && current.id === id && current.open && current.busy === null;
}

/** One question on screen at a time: the OpenAPI approval and model fallback come first. */
export function probeQuestionShown(
  probe: unknown,
  others: { approval: unknown; fallback: unknown },
): boolean {
  return probe !== null && others.approval === null && others.fallback === null;
}
