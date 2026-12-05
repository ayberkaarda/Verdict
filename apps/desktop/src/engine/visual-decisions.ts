import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

/** A decision on a visual finding taken in this window (SPEC §9.5). */
export type VisualDecisionRecord = { kind: 'approved'; at: number } | { kind: 'kept' };

interface VisualDecisionsState {
  byFinding: Readonly<Record<string, VisualDecisionRecord>>;
  decide: (findingId: string, decision: VisualDecisionRecord) => void;
}

/**
 * Keep and Approve decisions by finding id, so the card shows the outcome when the user comes
 * back to it. Approving is stored by the engine; keeping changes nothing there.
 */
export const visualDecisions = createStore<VisualDecisionsState>()((set) => ({
  byFinding: {},
  decide(findingId, decision) {
    set((state) => ({ byFinding: { ...state.byFinding, [findingId]: decision } }));
  },
}));

export function useVisualDecision(findingId: string): VisualDecisionRecord | undefined {
  return useStore(visualDecisions, (state) => state.byFinding[findingId]);
}
