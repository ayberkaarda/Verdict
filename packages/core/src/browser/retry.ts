import type { Finding, TestSpec } from '@verdict/shared';
import type { BrowserPool } from './pool.js';
import { cap } from './redaction.js';
import {
  runSpec,
  type RunSpecOptions,
  type SpecResult,
  type SpecResultStatus,
} from './spec-runner.js';

// Flaky retry (SPEC §9.1). A failed or timed-out test is retried once in a fresh BrowserContext
// (every `runSpec` call gets its own). When the retry passes, the result is `flaky` with two
// attempts and the evidence of both, and a `runner` finding draft is returned for the
// orchestrator to persist against the result. A retry makes no LLM call.

export type RetriedSpecStatus = SpecResultStatus | 'flaky';

/** A finding the runner produces itself (`source: 'runner'`), before it has ids. */
export type RunnerFindingDraft = Omit<
  Finding,
  'id' | 'runId' | 'resultId' | 'pageId' | 'observations'
> & {
  readonly source: 'runner';
  /**
   * Observations citing evidence by file path: the orchestrator maps each path to the id of the
   * evidence row it stored for the result.
   */
  readonly observations: { readonly text: string; readonly evidencePaths: string[] }[];
};

export interface RetriedSpecResult extends Omit<SpecResult, 'status'> {
  /** `flaky`: failed first, passed on the retry (counts as passed for `functional`, SPEC §7). */
  readonly status: RetriedSpecStatus;
  readonly attempts: 1 | 2;
  /** Every attempt in order; the result's own fields are those of the last one. */
  readonly attemptResults: readonly SpecResult[];
  /** The `flaky` finding draft when the retry passed. */
  readonly runnerFinding: RunnerFindingDraft | null;
}

/** Observation text limit (SPEC §8.4). */
const OBSERVATION_MAX = 300;
const TITLE_MAX = 120;

function retryable(result: SpecResult, signal: AbortSignal): boolean {
  return (
    (result.status === 'failed' || result.status === 'timeout') &&
    !result.cancelled &&
    result.skipReason === undefined &&
    !signal.aborted
  );
}

function flakyFinding(spec: TestSpec, first: SpecResult, opts: RunSpecOptions): RunnerFindingDraft {
  const step =
    first.failedStepIndex === null
      ? ''
      : ` at step ${String(first.failedStepIndex + 1)} (${spec.steps[first.failedStepIndex]?.action ?? 'unknown'})`;
  const outcome = first.status === 'timeout' ? 'timed out' : 'failed';
  const reason = first.errorMessage === null ? '' : `: ${first.errorMessage}`;
  const title = opts.redactor.redact(spec.title);
  return {
    source: 'runner',
    category: 'flaky',
    severity: 'low',
    confidence: 1,
    title: cap(`Flaky test: ${title}`, TITLE_MAX),
    observations: [
      {
        text: cap(
          `Attempt 1 ${outcome}${step}${reason}. Attempt 2 passed in a fresh browser context.`,
          OBSERVATION_MAX,
        ),
        evidencePaths: first.evidence.map((item) => item.path),
      },
    ],
    hypothesis:
      'The test failed once and passed when retried in a fresh browser context, so the failure ' +
      'depends on timing or state rather than on a deterministic defect.',
    recommendation:
      'Look for races between the page and the test: content or requests that settle late, ' +
      'state shared between tests, or time-dependent data.',
    reproductionSteps: [
      `Run the test "${title}" several times in a row.`,
      'Compare the failing attempt with a passing one.',
    ],
    patchDiff: null,
    patchStatus: 'none',
    files: [],
    critic: null,
    groupKey: `flaky:${spec.slug}`,
    ruleId: null,
    target: null,
  };
}

/**
 * Runs `spec` and retries a failure once in a fresh context (SPEC §9.1). Pass on retry gives
 * `flaky` with `attempts: 2`; failing twice gives the second attempt's status with the evidence
 * of both attempts.
 */
export async function runSpecWithRetry(
  pool: BrowserPool,
  spec: TestSpec,
  opts: RunSpecOptions,
): Promise<RetriedSpecResult> {
  const first = await runSpec(pool, spec, { ...opts, attempt: 1 });
  if (!retryable(first, opts.signal)) {
    return { ...first, attempts: 1, attemptResults: [first], runnerFinding: null };
  }
  const second = await runSpec(pool, spec, { ...opts, attempt: 2 });
  const flaky = second.status === 'passed';
  return {
    ...second,
    status: flaky ? 'flaky' : second.status,
    attempts: 2,
    attemptResults: [first, second],
    durationMs: first.durationMs + second.durationMs,
    evidence: [...first.evidence, ...second.evidence],
    runnerFinding: flaky ? flakyFinding(spec, first, opts) : null,
  };
}
