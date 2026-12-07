import type { ProbeRequestEntry } from '../engine/run-state';

/**
 * The renderer's side of a run's in-run probe authorisation requests (SPEC §4.6). Every answer is
 * bound to the request's identity, the run id and the origin, so a late reply can never close or
 * answer another question. One answer is in flight at a time; a question counts as answered only
 * once the engine accepted it, and an answer the engine refused (it no longer waits: withdrawn,
 * answered elsewhere or the run ended) turns the dialog into its withdrawn state.
 */
export type ProbeOutcome = 'authorised' | 'declined' | 'withdrawn';

export interface ProbeAnswerState {
  busy: { key: string; kind: 'authorise' | 'decline' } | null;
  /** Questions closed in this view, with how they ended. */
  closed: ReadonlyMap<string, { origin: string; outcome: ProbeOutcome }>;
  /** Questions the engine no longer waits for (shown as withdrawn until closed). */
  refused: ReadonlySet<string>;
  error: { key: string; message: string } | null;
}

export const initialProbeAnswers: ProbeAnswerState = {
  busy: null,
  closed: new Map(),
  refused: new Set(),
  error: null,
};

/** The identity of a request: run and origin (the engine keys pending questions the same way). */
export function probeKey(runId: string, origin: string): string {
  return `${runId}\n${origin.replace(/\/+$/, '')}`;
}

export function beginProbeAnswer(
  state: ProbeAnswerState,
  key: string,
  kind: 'authorise' | 'decline',
): ProbeAnswerState | null {
  if (state.busy !== null || state.closed.has(key) || state.refused.has(key)) {
    return null;
  }
  return { ...state, busy: { key, kind }, error: null };
}

export function settleProbeAnswer(
  state: ProbeAnswerState,
  key: string,
  origin: string,
  outcome: { accepted: boolean } | { error: string },
): ProbeAnswerState {
  // A reply for a question that is no longer the one in flight changes nothing.
  if (state.busy?.key !== key) {
    return state;
  }
  const kind = state.busy.kind;
  if ('error' in outcome) {
    return { ...state, busy: null, error: { key, message: outcome.error } };
  }
  if (!outcome.accepted) {
    return { ...state, busy: null, refused: new Set(state.refused).add(key) };
  }
  const closed = new Map(state.closed);
  closed.set(key, { origin, outcome: kind === 'authorise' ? 'authorised' : 'declined' });
  return { ...state, busy: null, error: null, closed };
}

/** Closes a withdrawn question (the Close button). */
export function closeWithdrawn(
  state: ProbeAnswerState,
  key: string,
  origin: string,
): ProbeAnswerState {
  if (state.closed.has(key)) {
    return state;
  }
  const closed = new Map(state.closed);
  closed.set(key, { origin, outcome: 'withdrawn' });
  return { ...state, closed };
}

/** The question to show: the oldest one of this run not closed in this view. */
export function openProbeRequest(
  runId: string,
  entries: readonly ProbeRequestEntry[],
  state: ProbeAnswerState,
): ProbeRequestEntry | null {
  return entries.find((entry) => !state.closed.has(probeKey(runId, entry.request.origin))) ?? null;
}

/** Questions closed in this view for `runId`, oldest first (the result cards). */
export function closedResults(
  runId: string,
  state: ProbeAnswerState,
): { origin: string; outcome: ProbeOutcome }[] {
  return [...state.closed.entries()]
    .filter(([key]) => key.startsWith(`${runId}\n`))
    .map(([, value]) => value);
}
