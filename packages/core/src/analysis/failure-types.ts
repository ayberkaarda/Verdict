/** Shared types of the failure analysis pipeline (SPEC §8.1). Additive changes only. */

/** One evidence item a finding can cite; ids are stable within a bundle, e.g. `console#3`, `net#1`. */
export interface EvidenceItem {
  readonly id: string;
  readonly kind: 'console' | 'page_error' | 'http_response' | 'transport_failure' | 'stderr' | 'stack' | 'aria_snapshot' | 'screenshot' | 'step';
  /** Redacted text content (screenshots carry a path instead). */
  readonly text: string;
  readonly url?: string;
  readonly status?: number;
  /** Service that produced stderr evidence. */
  readonly service?: string;
  /**
   * When the evidence was recorded (epoch ms). An `http_response` carries the time the browser
   * received it, so server stacks are correlated around that response rather than the step.
   */
  readonly at?: number;
}

/** A source location resolved from a stack frame (SPEC §8.3). */
export interface SourceLocation {
  /** Workspace-relative path, verified through PathPolicy. */
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly via: 'browser-source-map' | 'server-stack' | 'server-source-map';
  /** Lower when the correlation between failure and stack is heuristic. */
  readonly confidence: number;
}

/** The input of grouping: one failed (or flaky) test result with its evidence. */
export interface FailedResult {
  readonly resultId: string;
  readonly specId: string;
  readonly specTitle: string;
  readonly failedStepIndex: number | null;
  readonly failedStepAction: string | null;
  readonly errorMessage: string;
  readonly urlPath: string;
  readonly evidence: readonly EvidenceItem[];
  /** ISO timestamps bounding the failing step, used to correlate server stderr. */
  readonly stepStartedAt: string | null;
  readonly stepEndedAt: string | null;
}

/** Failures that share a root cause (SPEC §8.1 group_key). */
export interface FailureGroup {
  readonly groupKey: string;
  readonly results: readonly FailedResult[];
  /** The representative result whose evidence is sent to diagnosis. */
  readonly representative: FailedResult;
}
