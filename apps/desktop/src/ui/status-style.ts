import type { ComponentType, SVGProps } from 'react';
import {
  CheckIcon,
  ClockIcon,
  CrossIcon,
  DashIcon,
  PlusRingIcon,
  QueuedIcon,
  SpinnerIcon,
  ZigzagIcon,
} from '../components/icons';
import type { Severity, ServiceStatus } from '../engine/run-events';

/**
 * One status enum mapped to colour, glyph and word (DESIGN.md: never colour alone), shared by
 * StatusIcon, StatusChip, the test table and History. Class names are literal so Tailwind sees
 * them.
 */
export type DisplayStatus =
  'passed' | 'failed' | 'flaky' | 'healed' | 'skipped' | 'timeout' | 'running' | 'queued';

export interface StatusStyle {
  label: string;
  /** Text colour class. */
  text: string;
  /** Chip fill class (14%). */
  chip: string;
  /** Row tint class (6%), empty when the row stays neutral. */
  row: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** The glyph spins (running). */
  spins: boolean;
}

export const STATUS_STYLE: Record<DisplayStatus, StatusStyle> = {
  passed: {
    label: 'Passed',
    text: 'text-passed',
    chip: 'bg-passed/14',
    row: '',
    Icon: CheckIcon,
    spins: false,
  },
  failed: {
    label: 'Failed',
    text: 'text-failed',
    chip: 'bg-failed/14',
    row: 'bg-failed/6',
    Icon: CrossIcon,
    spins: false,
  },
  timeout: {
    label: 'Timed out',
    text: 'text-failed',
    chip: 'bg-failed/14',
    row: 'bg-failed/6',
    Icon: ClockIcon,
    spins: false,
  },
  flaky: {
    label: 'Flaky',
    text: 'text-flaky',
    chip: 'bg-flaky/14',
    row: '',
    Icon: ZigzagIcon,
    spins: false,
  },
  healed: {
    label: 'Healed',
    text: 'text-healed',
    chip: 'bg-healed/14',
    row: '',
    Icon: PlusRingIcon,
    spins: false,
  },
  skipped: {
    label: 'Skipped',
    text: 'text-skipped',
    chip: 'bg-bg-3',
    row: '',
    Icon: DashIcon,
    spins: false,
  },
  running: {
    label: 'Running',
    text: 'text-accent',
    chip: 'bg-accent/14',
    row: '',
    Icon: SpinnerIcon,
    spins: true,
  },
  queued: {
    label: 'Queued',
    text: 'text-text-3',
    chip: 'bg-bg-3',
    row: '',
    Icon: QueuedIcon,
    spins: false,
  },
};

export type ScoreBand = 'passed' | 'flaky' | 'failed' | 'na';

/** Score bands are presentation only: ≥85 passed, 60–84 flaky, <60 failed, n/a stays empty. */
export function scoreBand(score: number | null | undefined): ScoreBand {
  if (score === null || score === undefined) {
    return 'na';
  }
  const value = Math.round(score * 100);
  if (value >= 85) {
    return 'passed';
  }
  return value >= 60 ? 'flaky' : 'failed';
}

export const BAND_TEXT: Record<ScoreBand, string> = {
  passed: 'text-passed',
  flaky: 'text-flaky',
  failed: 'text-failed',
  na: 'text-text-3',
};

export const BAND_FILL: Record<ScoreBand, string> = {
  passed: 'bg-passed',
  flaky: 'bg-flaky',
  failed: 'bg-failed',
  na: 'bg-transparent',
};

export const BAND_STROKE: Record<ScoreBand, string> = {
  passed: 'stroke-passed',
  flaky: 'stroke-flaky',
  failed: 'stroke-failed',
  na: 'stroke-transparent',
};

/** Service chip states (DESIGN.md: starting = accent, up = passed, reused = text-2, failed). */
export const SERVICE_STYLE: Record<ServiceStatus, { dot: string; text: string; label: string }> = {
  starting: { dot: 'bg-accent', text: 'text-accent', label: 'starting' },
  up: { dot: 'bg-passed', text: 'text-passed', label: 'up' },
  reused: { dot: 'bg-text-2', text: 'text-text-2', label: 'reused' },
  failed: { dot: 'bg-failed', text: 'text-failed', label: 'failed' },
};

export const SEVERITY_ORDER: readonly Severity[] = ['critical', 'high', 'medium', 'low'];

/** Critical and high read as failed, medium as flaky (DESIGN.md), low stays neutral. */
export const SEVERITY_TEXT: Record<Severity, string> = {
  critical: 'text-failed',
  high: 'text-failed',
  medium: 'text-flaky',
  low: 'text-text',
};

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};
