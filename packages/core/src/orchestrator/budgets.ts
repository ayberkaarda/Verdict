// Run budgets (SPEC §3.1). The global deadline is enforced by the orchestrator; each phase has a
// sub-budget, and an exhausted phase is shortened, never fatal.

import type { RunMode } from '@verdict/shared';

export interface RunBudget {
  readonly totalMs: number;
  /** Upper bound; the calibrated value may be lower (SPEC §3.5). */
  readonly maxTests: number;
  readonly llmCalls: number;
  readonly adaptiveRounds: number;
  readonly sast: boolean;
  readonly securityProbes: boolean;
}

export const BUDGETS: Readonly<Record<RunMode, RunBudget>> = {
  quick: {
    totalMs: 5 * 60_000,
    maxTests: 25,
    llmCalls: 6,
    adaptiveRounds: 0,
    sast: false,
    securityProbes: false,
  },
  standard: {
    totalMs: 15 * 60_000,
    maxTests: 80,
    llmCalls: 20,
    adaptiveRounds: 2,
    sast: true,
    securityProbes: false,
  },
  deep: {
    totalMs: 45 * 60_000,
    maxTests: 200,
    llmCalls: 60,
    adaptiveRounds: 5,
    sast: true,
    securityProbes: true,
  },
};

/**
 * Phase sub-budgets. Quick mode values come from SPEC §3.1 (discover 20 s, app start 60 s, run
 * 120 s). The run budget covers crawling and the smoke specs together, because smoke specs execute
 * while the crawler is still discovering pages (SPEC §4.7); the crawl itself may use at most
 * `crawlMs` of it so that the last discovered pages still get their smoke tests. With the LLM in
 * play, planning and generation overlap crawling and running (SPEC §4.7), and the run budget is
 * extended by their sub-budgets so generated specs still get to run.
 */
export interface PhaseBudgets {
  readonly discoverMs: number;
  readonly startMs: number;
  readonly crawlMs: number;
  readonly runMs: number;
  /** PLANNING: calibration or warm-up wait plus the plan call and its retry (SPEC §3.1). */
  readonly planMs: number;
  /** GENERATING: the streamed generate call and its retry. */
  readonly generateMs: number;
  /** ANALYZING (Phase 3). */
  readonly analyzeMs: number;
  /** Locating and parsing OpenAPI documents (SPEC §9.4); approvals wait on the run budget. */
  readonly openapiMs: number;
  /** Visual captures and comparisons of kept pages (SPEC §9.5). */
  readonly visualMs: number;
  /**
   * SCANNING (SPEC §4.7): waiting for the background SAST walk and audit, the header rules and LLM
   * verification. Zero in Quick mode, which does not scan.
   */
  readonly scanMs: number;
  /**
   * Run time kept free for SCANNING: ADAPTING starts no round with less than this (plus a small
   * margin) left before the report.
   */
  readonly scanReserveMs: number;
  /**
   * PROBING (SPEC §9.7): active security probes after SCANNING, Deep only. PROBING gets at most
   * this, capped by the time left; zero in Quick and Standard mode.
   */
  readonly probeMs: number;
  /**
   * Run time kept free for PROBING on top of `scanReserveMs`: Deep ADAPTING starts no round with
   * less than both reserves (plus a small margin) left. Zero where probes do not run.
   */
  readonly probeReserveMs: number;
  /** Time reserved after the deadline-bound work for teardown and the report. */
  readonly reportMs: number;
}

export const PHASE_BUDGETS: Readonly<Record<RunMode, PhaseBudgets>> = {
  quick: {
    discoverMs: 20_000,
    startMs: 60_000,
    crawlMs: 90_000,
    runMs: 120_000,
    planMs: 45_000,
    generateMs: 60_000,
    analyzeMs: 45_000,
    openapiMs: 15_000,
    visualMs: 30_000,
    scanMs: 0,
    scanReserveMs: 0,
    probeMs: 0,
    probeReserveMs: 0,
    reportMs: 10_000,
  },
  standard: {
    discoverMs: 20_000,
    startMs: 60_000,
    crawlMs: 120_000,
    runMs: 300_000,
    planMs: 60_000,
    generateMs: 180_000,
    analyzeMs: 120_000,
    openapiMs: 20_000,
    visualMs: 60_000,
    scanMs: 90_000,
    scanReserveMs: 30_000,
    probeMs: 0,
    probeReserveMs: 0,
    reportMs: 15_000,
  },
  deep: {
    discoverMs: 30_000,
    startMs: 60_000,
    crawlMs: 180_000,
    runMs: 900_000,
    planMs: 90_000,
    generateMs: 300_000,
    analyzeMs: 300_000,
    openapiMs: 30_000,
    visualMs: 120_000,
    scanMs: 180_000,
    scanReserveMs: 60_000,
    probeMs: 90_000,
    probeReserveMs: 45_000,
    reportMs: 30_000,
  },
};

/** Crawl limits (SPEC §3.2): same origin, BFS, max depth 2, max 40 pages. */
export const CRAWL_MAX_DEPTH = 2;
export const CRAWL_MAX_PAGES = 40;

/** Cancel must finish within 2 s (SPEC §3.1); teardown gets most of it. */
export const CANCEL_BUDGET_MS = 2_000;

/**
 * How long a cancelled run waits for its own teardown before it reports anyway. Teardown is
 * expected within `CANCEL_BUDGET_MS`; the limit only bounds a stalled one, so `run_finished`
 * (after which a front end may exit) never arrives while owned processes are still being stopped
 * unless teardown has hung. It matches the shell's 5 s shutdown wait (SPEC §4.5).
 */
export const CANCEL_TEARDOWN_LIMIT_MS = 5_000;

/** Planning starts once the crawler has finished this many pages, or the crawl ended (SPEC §4.7). */
export const PLAN_AFTER_PAGES = 5;
