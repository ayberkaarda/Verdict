import type { OpenApiApprovalRequest } from '../engine/run-events';

/**
 * The renderer's side of answering a run's OpenAPI approval requests (SPEC §9.4): one answer in
 * flight at a time, an origin counts as answered only when the engine accepted the answer, and
 * an error belongs to the origin it was raised for.
 */
export interface OpenApiAnswerState {
  busy: { origin: string; kind: 'approve' | 'skip' } | null;
  /** Origins whose answer the engine accepted in this view. */
  answered: ReadonlySet<string>;
  error: { origin: string; message: string } | null;
}

export const initialAnswerState: OpenApiAnswerState = {
  busy: null,
  answered: new Set(),
  error: null,
};

/** Starts an answer; `null` while another one is in flight (it must not be sent twice). */
export function beginAnswer(
  state: OpenApiAnswerState,
  origin: string,
  kind: 'approve' | 'skip',
): OpenApiAnswerState | null {
  if (state.busy !== null) {
    return null;
  }
  return { ...state, busy: { origin, kind }, error: null };
}

/** The engine's reply (`accepted`), or the message of a failed call. */
export type AnswerOutcome = { accepted: boolean } | { error: string };

const NOT_ACCEPTED =
  'The answer was not accepted: the run is no longer waiting for it, or the checklist changed.';

export function settleAnswer(
  state: OpenApiAnswerState,
  origin: string,
  outcome: AnswerOutcome,
): OpenApiAnswerState {
  if ('error' in outcome) {
    return { ...state, busy: null, error: { origin, message: outcome.error } };
  }
  if (!outcome.accepted) {
    return { ...state, busy: null, error: { origin, message: NOT_ACCEPTED } };
  }
  return { ...state, busy: null, error: null, answered: new Set(state.answered).add(origin) };
}

/** The error to show for `origin`, if it was raised for it. */
export function answerError(state: OpenApiAnswerState, origin: string): string | null {
  return state.error?.origin === origin ? state.error.message : null;
}

/** The request to show: the oldest pending one not answered in this view. */
export function openRequest(
  pending: readonly OpenApiApprovalRequest[],
  state: OpenApiAnswerState,
): OpenApiApprovalRequest | null {
  return pending.find((request) => !state.answered.has(request.origin)) ?? null;
}
