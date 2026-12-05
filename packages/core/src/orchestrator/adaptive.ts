// ADAPTING (SPEC §3.1, §4.7): after ANALYZING, a Standard or Deep run asks the planner model for
// at most N follow-up specs per round, aimed at what the analysis found: failed tests, findings,
// and pages no functional test covers yet. The focus areas are chosen deterministically; only the
// specs come from the model. A returned spec is admitted only when it is new (no slug or
// normalised step list of a spec this run already has, kept, smoke, generated or adaptive, nor of
// a kept or retired spec of the project) and relevant (every `goto` lands on a discovered route or
// crawled page on one of the run's origins).

import type { AdaptiveStopReason, FindingSummary, Step, TestSpec } from '@verdict/shared';
import type { TestPlan, TestPlanItem } from '../ai/planner.js';
import { destinationOrigin, type OriginSet } from '../network/origin-set.js';
import { routeChecker } from './run-helpers.js';
import { stepsIdentity } from './spec-identity.js';

/**
 * N: the most specs one ADAPTING round requests. The request is `min(N, room under the run's one
 * test cap, the calibrated estimate)`, so a round never asks for specs the run could not run.
 */
export const ADAPTIVE_SPECS_PER_ROUND = 8;

/** A round starts only with at least this much run time left before the report. */
export const ADAPTIVE_MIN_REMAINING_MS = 2_000;

/** The log line for each reason ADAPTING stops. */
export const ADAPTIVE_STOP_MESSAGES: Readonly<Record<AdaptiveStopReason, string>> = {
  round_cap: 'adapting ended: every adaptive round of this mode ran',
  no_llm: 'adapting skipped: no planner model can be used',
  llm_calls: 'adapting stopped: no LLM call is left on the counter',
  test_cap: "adapting stopped: the run's test cap is reached",
  time: 'adapting stopped: too little run time is left',
  no_targets: 'adapting stopped: the analysis left nothing to follow up',
  nothing_new: 'adapting stopped: the last round added no new spec',
};

/** How many specs a round requests (SPEC §3.1): never more than N or than the run has room for. */
export function adaptiveRequestSize(room: number, calibratedMaxTests: number | null): number {
  const cap = calibratedMaxTests ?? ADAPTIVE_SPECS_PER_ROUND;
  return Math.max(0, Math.min(ADAPTIVE_SPECS_PER_ROUND, Math.floor(room), Math.floor(cap)));
}

/** A failed or timed-out result of the run, as ANALYZING saw it. */
export interface AdaptiveFailure {
  readonly title: string;
  /** The path the failing spec was on. */
  readonly urlPath: string;
}

export interface AdaptivePlanInput {
  readonly failures: readonly AdaptiveFailure[];
  readonly findings: readonly Pick<FindingSummary, 'title' | 'target' | 'severity'>[];
  /** Route paths found in the source. */
  readonly routes: readonly string[];
  /** Requested and final URLs of crawled pages. */
  readonly pageUrls: readonly string[];
  /** Specs of the run (any origin): a page a non-smoke spec starts on is covered. */
  readonly specs: readonly Pick<TestSpec, 'origin' | 'steps'>[];
  /** Focus areas earlier rounds already used; updated with the ones this plan picks. */
  readonly targeted: Set<string>;
  readonly limit: number;
}

const SEVERITY_RANK: Record<FindingSummary['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/**
 * The focus areas of one round, as a test plan for the adaptive prompt: failures first, then
 * findings by severity, then uncovered pages; one item per page and kind, never one an earlier
 * round used, at most `limit`.
 */
export function buildAdaptivePlan(input: AdaptivePlanInput): TestPlan {
  const relevant = routeChecker(input.routes, input.pageUrls);
  const tests: TestPlanItem[] = [];
  const add = (key: string, item: TestPlanItem): void => {
    if (tests.length >= input.limit || input.targeted.has(key)) return;
    if (!relevant(item.entryPath)) return;
    input.targeted.add(key);
    tests.push(item);
  };

  for (const failure of input.failures) {
    const path = appPath(failure.urlPath);
    if (path === null) continue;
    add(`failure:${path}`, {
      title: clip(`Follow up the failure on ${path}`, 120),
      category: 'custom',
      priority: 'p1',
      entryPath: path,
      goal: clip(
        `A test failed here ("${failure.title}"); cover the same page from another angle and assert the expected outcome`,
        300,
      ),
      requiresAuth: false,
    });
  }

  const findings = [...input.findings].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );
  for (const finding of findings) {
    const path = finding.target === null ? null : appPath(finding.target);
    if (path === null) continue;
    add(`finding:${path}`, {
      title: clip(`Follow up the finding on ${path}`, 120),
      category: 'custom',
      priority: finding.severity === 'critical' || finding.severity === 'high' ? 'p1' : 'p2',
      entryPath: path,
      goal: clip(
        `A finding was reported here ("${finding.title}"); cover the behavior around it and assert the expected outcome`,
        300,
      ),
      requiresAuth: false,
    });
  }

  const covered = new Set<string>();
  for (const spec of input.specs) {
    if (spec.origin === 'smoke') continue;
    for (const step of spec.steps) {
      if (step.action !== 'goto') continue;
      const path = appPath(step.path);
      if (path !== null) covered.add(path);
    }
  }
  const candidates = [
    ...input.pageUrls.map((url) => appPath(url)),
    // Routes with parameters need a concrete page; only literal ones are offered.
    ...input.routes.filter((route) => !/[[\]:*{}]/.test(route)).map((route) => appPath(route)),
  ];
  for (const path of candidates) {
    if (path === null || covered.has(path)) continue;
    add(`uncovered:${path}`, {
      title: clip(`Cover ${path}`, 120),
      category: 'custom',
      priority: 'p2',
      entryPath: path,
      goal: 'No functional test covers this page yet; exercise its main controls and assert their outcome',
      requiresAuth: false,
    });
  }
  return { tests };
}

/** Why an adaptive spec was refused, or `accepted`. */
export type AdaptiveVerdict = 'accepted' | 'duplicate' | 'irrelevant';

/**
 * Admission of adaptive specs (SPEC §3.4, §4.7): the identities of every spec the run has, and
 * where a spec may go.
 */
export class AdaptiveGate {
  private readonly slugs = new Set<string>();
  private readonly steps = new Set<string>();
  private readonly relevant: (path: string) => boolean;
  private readonly origins: OriginSet;
  private readonly baseUrl: string;

  constructor(options: {
    readonly routes: readonly string[];
    readonly pageUrls: readonly string[];
    readonly origins: OriginSet;
    readonly baseUrl: string;
  }) {
    const entryOrigin = destinationOrigin(options.baseUrl);
    this.relevant = routeChecker(
      options.routes,
      options.pageUrls.filter(
        (url) => entryOrigin !== null && destinationOrigin(url) === entryOrigin,
      ),
    );
    this.origins = options.origins;
    this.baseUrl = options.baseUrl;
  }

  /** Remembers a spec of the run (or of the project) so a later one cannot repeat it. */
  remember(slug: string, steps: readonly Step[]): void {
    this.slugs.add(slug);
    const key = stepsIdentity(steps);
    if (key !== null) this.steps.add(key);
  }

  /**
   * Whether `spec` may run as a new adaptive spec. An accepted spec is remembered at once, so the
   * next one in the batch cannot repeat it.
   */
  check(spec: Pick<TestSpec, 'slug' | 'steps'>): AdaptiveVerdict {
    if (!this.isRelevant(spec.steps)) return 'irrelevant';
    const key = stepsIdentity(spec.steps);
    if (this.slugs.has(spec.slug) || (key !== null && this.steps.has(key))) return 'duplicate';
    this.remember(spec.slug, spec.steps);
    return 'accepted';
  }

  /** It starts somewhere, and every `goto` resolves to a run origin and a discovered page. */
  private isRelevant(steps: readonly Step[]): boolean {
    const gotos = steps.filter((step) => step.action === 'goto');
    if (gotos.length === 0 || steps[0]?.action !== 'goto') return false;
    return gotos.every((step) => {
      const resolved = this.origins.resolveAppPath(step.path, this.baseUrl);
      return resolved.ok && this.relevant(resolved.url.pathname);
    });
  }
}

/** The path and query of an app path or absolute URL; null when it is neither. */
function appPath(value: string): string | null {
  if (value.startsWith('/') && !value.startsWith('//')) {
    const parsed = URL.parse(value, 'http://localhost');
    return parsed === null ? null : `${parsed.pathname}${parsed.search}`;
  }
  const parsed = URL.parse(value);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  return `${parsed.pathname}${parsed.search}`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
