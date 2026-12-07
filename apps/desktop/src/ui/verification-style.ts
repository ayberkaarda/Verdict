import type { ComponentType, SVGProps } from 'react';
import {
  CheckCircleIcon,
  CheckSquareIcon,
  QuestionCircleIcon,
  SlashCircleIcon,
} from '../components/icons';
import type { FindingVerification } from '../engine/audit-types';

/**
 * Verification states mapped to chip, glyph and word (DESIGN.md "Verification states"; never
 * colour alone). Class names are literal so Tailwind sees them.
 */
export interface VerificationStyle {
  label: string;
  /** Chip classes: fill, border and text. */
  chip: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** The label carries the verified confidence (`LLM-verified 0.91`, `Rejected 0.12`). */
  withConfidence: boolean;
  /** What it means for the score, for screen readers and tooltips. */
  meaning: string;
}

export const VERIFICATION_STYLE: Readonly<Record<FindingVerification, VerificationStyle>> = {
  deterministic: {
    label: 'Deterministic',
    chip: 'border-transparent bg-bg-3 text-text-2',
    Icon: CheckSquareIcon,
    withConfidence: false,
    meaning: 'rule match, counts toward security',
  },
  llm_confirmed: {
    label: 'LLM-verified',
    chip: 'border-transparent bg-bg-3 text-text',
    Icon: CheckCircleIcon,
    withConfidence: true,
    meaning: 'confirmed by the analyzer model; counts at 0.80 or above',
  },
  unverified: {
    label: 'Unverified',
    chip: 'border-warn/40 bg-warn/12 text-warn',
    Icon: QuestionCircleIcon,
    withConfidence: false,
    meaning: 'not verified, not counted',
  },
  llm_rejected: {
    label: 'Rejected',
    chip: 'border-line-2 bg-transparent text-text-3',
    Icon: SlashCircleIcon,
    withConfidence: true,
    meaning: 'rejected by verification, not counted',
  },
};
