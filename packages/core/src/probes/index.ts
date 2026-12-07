// Active security probes of Deep runs (SPEC §4.6, §9.7).

import type { ProbeRunInput, ProbeRunResult } from './types.js';

export * from './types.js';
export * from './limits.js';

/** Runs the probes in `PROBE_ORDER` against the scope's origins. */
export const runProbes: (input: ProbeRunInput) => Promise<ProbeRunResult> = () =>
  Promise.reject(new Error('runProbes is not implemented'));
