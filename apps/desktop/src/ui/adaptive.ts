/**
 * Words for why ADAPTING stopped or was skipped (SPEC §3.1, §4.7), from the engine's stop line
 * (`adapting stopped: the run's test cap is reached` → `test cap`). `null`: not known yet.
 */
export function adaptStopWord(stop: string | null): string | null {
  if (stop === null) return null;
  if (stop.includes('no planner model')) return 'no model';
  if (stop.includes('no LLM call')) return 'no calls left';
  if (stop.includes('test cap')) return 'test cap';
  if (stop.includes('run time')) return 'no time left';
  if (stop.includes('nothing to follow up')) return 'nothing to follow';
  if (stop.includes('no new spec')) return 'nothing new';
  return 'not needed';
}

/** "Every adaptive round of this mode ran." */
export function stopSentence(stop: string): string {
  return `${stop.charAt(0).toUpperCase()}${stop.slice(1)}.`;
}
