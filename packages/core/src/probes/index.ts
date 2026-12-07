// Active security probes of Deep runs (SPEC §4.6, §9.7).

export * from './types.js';
export * from './limits.js';
export { buildProbeSurface, SURFACE_LIMITS } from './surface.js';
export type { ProbeSurfaceInput, SurfaceCrawlPage } from './surface.js';
export {
  createNonce,
  findStackTrace,
  rateLimitSignal,
  REDIRECT_PARAMS,
  REDIRECT_PROBE_HOST,
  xssMarker,
} from './markers.js';
export { PROBE_CHECKS } from './checks/index.js';
export type { ProbeCheckMap } from './checks/index.js';
export { runProbes } from './probe-runner.js';
export type { RunProbesOptions } from './probe-runner.js';
export { probeExchangeJson, probeFinding, probeFindings, probeTarget } from './to-findings.js';
export type { ProbeFindingContext, ProbeFindingParts } from './to-findings.js';
export { createProbeBudget } from './budget.js';
export type { ControlledProbeBudget, ProbeBudgetOptions } from './budget.js';
export { createProbeScope, isProbeLoopbackHost } from './scope.js';
export { createProbeClientFactory } from './browser.js';
export type { ProbeClientDependencies } from './browser.js';
