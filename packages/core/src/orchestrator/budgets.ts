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
 * `crawlMs` of it so that the last discovered pages still get their smoke tests. Phase 2 adds the
 * plan, generate and analyze budgets.
 */
export interface PhaseBudgets {
  readonly discoverMs: number;
  readonly startMs: number;
  readonly crawlMs: number;
  readonly runMs: number;
  /** Time reserved after the deadline-bound work for teardown and the report. */
  readonly reportMs: number;
}

export const PHASE_BUDGETS: Readonly<Record<RunMode, PhaseBudgets>> = {
  quick: { discoverMs: 20_000, startMs: 60_000, crawlMs: 90_000, runMs: 120_000, reportMs: 10_000 },
  standard: {
    discoverMs: 20_000,
    startMs: 60_000,
    crawlMs: 120_000,
    runMs: 300_000,
    reportMs: 15_000,
  },
  deep: {
    discoverMs: 30_000,
    startMs: 60_000,
    crawlMs: 180_000,
    runMs: 900_000,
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
