import type { ComponentType, SVGProps } from 'react';
import { CheckIcon, CrossIcon, DashIcon, WarningIcon } from '../components/icons';
import type { FindingSource, PatchStatus } from '../engine/history-types';

/**
 * Finding sources and patch states mapped to words, glyphs and colours (DESIGN.md: never colour
 * alone). Class names are literal so Tailwind sees them.
 */
export const SOURCE_LABEL: Record<FindingSource, string> = {
  catalog: 'catalog',
  llm: 'llm',
  runner: 'runner',
  scanner: 'scanner',
  visual: 'visual',
  probe: 'probe',
};

/** What each source means, for the badge's tooltip and accessible name. */
export const SOURCE_TITLE: Record<FindingSource, string> = {
  catalog: 'Diagnosed by a known-failure rule, without a model call',
  llm: 'Diagnosed by the analyzer model, checked by the critic',
  runner: 'Reported by the test runner itself',
  scanner: 'Reported by a scanner',
  visual: 'Visual comparison with the approved baseline',
  probe: 'Reported by a probe',
};

export interface PatchStyle {
  label: string;
  text: string;
  chip: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
}

export const PATCH_STYLE: Record<PatchStatus, PatchStyle> = {
  applies: {
    label: 'Applies cleanly',
    text: 'text-passed',
    chip: 'bg-passed/14',
    Icon: CheckIcon,
  },
  does_not_apply: {
    label: 'Does not apply',
    text: 'text-failed',
    chip: 'bg-failed/14',
    Icon: CrossIcon,
  },
  rejected: {
    label: 'Rejected',
    text: 'text-warn',
    chip: 'bg-warn/14',
    Icon: WarningIcon,
  },
  none: {
    label: 'No patch',
    text: 'text-text-3',
    chip: 'bg-bg-3',
    Icon: DashIcon,
  },
};

/** One sentence under the patch badge (SPEC §8.5: "applies" is not "correct"). */
export const PATCH_NOTE: Record<PatchStatus, string> = {
  applies:
    'The hunks match the current files. That is not proof the fix is right: review it before you apply it.',
  does_not_apply:
    'At least one hunk does not match the current files, so the patch is shown for reference only.',
  rejected: 'The patch touched a path the critic could not verify, so it is not shown.',
  none: 'The analysis proposed no patch for this failure.',
};

/** Confidence in [0, 1] as a percentage word. */
export function confidenceText(value: number): string {
  return `${String(Math.round(value * 100))}%`;
}
