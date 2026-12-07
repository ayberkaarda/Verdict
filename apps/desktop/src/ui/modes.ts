import type { LlmRole } from '../engine/provider-types';
import type { RunMode, RunPhase } from '../engine/run-events';

/** Run budgets (SPEC §3.1) as the mode picker and RunView show them. */
export interface ModeInfo {
  mode: RunMode;
  label: string;
  totalMs: number;
  maxTests: number;
  /** Inference requests per run, calibration and retries included (SPEC §3.1, §3.2). */
  llmCalls: number;
  extras: string;
  /** Whether the mode can be started from the Dashboard. */
  available: boolean;
  /** ADAPTING rounds after the first analysis (SPEC §3.1). */
  adaptiveRounds: number;
  /** Shown on the right of the adaptive row: what else the mode runs. */
  addOns: string;
  /** One sentence beside Run Verdict: what the mode adds. */
  adds: string;
  /** The time one adaptive round may take, for its phase-bar segment (request and run). */
  adaptRoundMs: number;
  /** SCANNING's share of the budget (SPEC §3.1); 0 when the mode has no scanner. */
  scanMs: number;
  /** PROBING's share of the budget (SPEC §3.1, §9.7); 0 when the mode has no security probes. */
  probeMs: number;
}

export const MODES: readonly ModeInfo[] = [
  {
    mode: 'quick',
    label: 'Quick',
    totalMs: 5 * 60_000,
    maxTests: 25,
    llmCalls: 6,
    extras: 'Crawl and smoke tests',
    available: true,
    adaptiveRounds: 0,
    addOns: 'no SAST',
    adds: 'Crawl, smoke and planned tests, then one analysis.',
    adaptRoundMs: 0,
    scanMs: 0,
    probeMs: 0,
  },
  {
    mode: 'standard',
    label: 'Standard',
    totalMs: 15 * 60_000,
    maxTests: 80,
    llmCalls: 20,
    extras: '+ 2 adaptive rounds, SAST',
    available: true,
    adaptiveRounds: 2,
    addOns: '+ SAST',
    adds: 'Up to 2 adaptive rounds after the first analysis, then SAST.',
    adaptRoundMs: 90_000,
    scanMs: 90_000,
    probeMs: 0,
  },
  {
    mode: 'deep',
    label: 'Deep',
    totalMs: 45 * 60_000,
    maxTests: 200,
    llmCalls: 60,
    extras: '+ 5 adaptive rounds, security probes',
    available: true,
    adaptiveRounds: 5,
    addOns: '+ SAST, security probes',
    adds: 'Up to 5 adaptive rounds, SAST, then active security probes against this run’s loopback origins.',
    adaptRoundMs: 120_000,
    scanMs: 180_000,
    probeMs: 90_000,
  },
];

export function modeInfo(mode: RunMode): ModeInfo {
  const info = MODES.find((entry) => entry.mode === mode);
  if (info === undefined) {
    throw new Error(`Unknown mode ${mode}`);
  }
  return info;
}

/** One segment of the phase bar. */
export interface PhaseSlot {
  phase: RunPhase;
  label: string;
  /** Sub-budget in Quick mode; the bar's flex weight (SPEC §3.1). */
  quickBudgetMs: number;
  /** The model role the phase needs; without it the phase is skipped. */
  role?: LlmRole;
}

/**
 * The phase bar, in run order. Quick sub-budgets from SPEC §3.1 (discover 20 s, app start 60 s,
 * plan 45 s, generate 60 s, run 120 s, analyze 45 s); crawl, scan and report have no stated
 * sub-budget and get a short segment.
 */
export const PHASE_SLOTS: readonly PhaseSlot[] = [
  { phase: 'discovering', label: 'Discover', quickBudgetMs: 20_000 },
  { phase: 'starting_app', label: 'Start app', quickBudgetMs: 60_000 },
  { phase: 'crawling', label: 'Crawl', quickBudgetMs: 30_000 },
  { phase: 'planning', label: 'Plan', quickBudgetMs: 45_000, role: 'planner' },
  { phase: 'generating', label: 'Generate', quickBudgetMs: 60_000, role: 'planner' },
  { phase: 'running', label: 'Run', quickBudgetMs: 120_000 },
  { phase: 'analyzing', label: 'Analyze', quickBudgetMs: 45_000, role: 'analyzer' },
  { phase: 'scanning', label: 'Scan', quickBudgetMs: 30_000 },
  // Deep only: PROBING has its own share (`ModeInfo.probeMs`); other modes show no segment.
  { phase: 'probing', label: 'Probe', quickBudgetMs: 0 },
  { phase: 'reporting', label: 'Report', quickBudgetMs: 20_000 },
];

/** Which roles have a model, for the skip reasons of model phases. */
export type ModelRoles = Readonly<Record<LlmRole, boolean>>;

const NO_MODELS: ModelRoles = { planner: false, analyzer: false };

/** Why a phase was skipped, for the label under its segment. */
export function skipReason(
  slot: PhaseSlot,
  mode: RunMode,
  attach: boolean,
  models: ModelRoles = NO_MODELS,
): string {
  if (slot.role !== undefined) {
    if (!models[slot.role]) {
      return 'no model';
    }
    // Failure analysis arrives with Phase 3; with a model the phase still has nothing to run.
    return slot.role === 'analyzer' ? 'later phase' : 'skipped';
  }
  if (slot.phase === 'scanning' && mode === 'quick') {
    return 'not in Quick';
  }
  if (slot.phase === 'starting_app' && attach) {
    return 'attached';
  }
  return 'skipped';
}
