import type { RunMode, RunPhase } from '../engine/run-events';

/** Run budgets (SPEC §3.1) as the mode picker and RunView show them. */
export interface ModeInfo {
  mode: RunMode;
  label: string;
  totalMs: number;
  maxTests: number;
  extras: string;
  /** Phase 1 runs Quick only; the others come with later phases. */
  available: boolean;
}

export const MODES: readonly ModeInfo[] = [
  {
    mode: 'quick',
    label: 'Quick',
    totalMs: 5 * 60_000,
    maxTests: 25,
    extras: 'Crawl and smoke tests',
    available: true,
  },
  {
    mode: 'standard',
    label: 'Standard',
    totalMs: 15 * 60_000,
    maxTests: 80,
    extras: '+ 2 adaptive rounds, SAST',
    available: false,
  },
  {
    mode: 'deep',
    label: 'Deep',
    totalMs: 45 * 60_000,
    maxTests: 200,
    extras: '+ 5 adaptive rounds, security probes',
    available: false,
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
  /** Needs a model: skipped in Phase 1. */
  needsModel: boolean;
}

/**
 * The phase bar, in run order. Quick sub-budgets from SPEC §3.1 (discover 20 s, app start 60 s,
 * plan 45 s, generate 60 s, run 120 s, analyze 45 s); crawl, scan and report have no stated
 * sub-budget and get a short segment.
 */
export const PHASE_SLOTS: readonly PhaseSlot[] = [
  { phase: 'discovering', label: 'Discover', quickBudgetMs: 20_000, needsModel: false },
  { phase: 'starting_app', label: 'Start app', quickBudgetMs: 60_000, needsModel: false },
  { phase: 'crawling', label: 'Crawl', quickBudgetMs: 30_000, needsModel: false },
  { phase: 'planning', label: 'Plan', quickBudgetMs: 45_000, needsModel: true },
  { phase: 'generating', label: 'Generate', quickBudgetMs: 60_000, needsModel: true },
  { phase: 'running', label: 'Run', quickBudgetMs: 120_000, needsModel: false },
  { phase: 'analyzing', label: 'Analyze', quickBudgetMs: 45_000, needsModel: true },
  { phase: 'scanning', label: 'Scan', quickBudgetMs: 30_000, needsModel: false },
  { phase: 'reporting', label: 'Report', quickBudgetMs: 20_000, needsModel: false },
];

/** Why a phase was skipped, for the label under its segment. */
export function skipReason(slot: PhaseSlot, mode: RunMode, attach: boolean): string {
  if (slot.needsModel) {
    return 'no model';
  }
  if (slot.phase === 'scanning' && mode === 'quick') {
    return 'not in Quick';
  }
  if (slot.phase === 'starting_app' && attach) {
    return 'attached';
  }
  return 'skipped';
}
