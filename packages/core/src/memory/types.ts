// Value types of the regression memory (SPEC §3.4, §6, §9.2) that depend on the TestSpec DSL and
// therefore live in core rather than in the shared domain module.

import { z } from 'zod';
import {
  IdSchema,
  LocatorSchema,
  TimestampSchema,
  type ElementFingerprint,
  type SpecOrigin,
  type SpecRevisionReason,
  type Step,
  type TestResultStatus,
  type TestSpec,
} from '@verdict/shared';

/** A fingerprint identifier a healed element agreed on (SPEC §9.2). */
export const HealIdentifierSchema = z.enum([
  'testId',
  'inputName',
  'placeholder',
  'label',
  'name',
  'nearbyText',
]);
export type HealIdentifier = z.infer<typeof HealIdentifierSchema>;

/** One step whose locator was healed during a run (stored in `test_results.heal_json`). */
export const HealedStepSchema = z.object({
  stepIndex: z.int().nonnegative(),
  oldLocator: LocatorSchema,
  newLocator: LocatorSchema,
  /** Identifiers the healed element shares with the last passing fingerprint. */
  matched: z.array(HealIdentifierSchema).min(1),
});
export type HealedStep = z.infer<typeof HealedStepSchema>;

/** `test_results.heal_json` as written by {@link SpecStore.recordResult}. */
export const ResultHealSchema = z.object({ steps: z.array(HealedStepSchema).min(1) });
export type ResultHeal = z.infer<typeof ResultHealSchema>;

/**
 * A heal waiting for the user's decision (`test_specs.pending_heal_json`, SPEC §9.2). It applies to
 * `baseRevisionId` only; once the spec has moved to another revision it can no longer be approved.
 */
export const PendingHealSchema = z.object({
  baseRevisionId: IdSchema,
  runId: IdSchema,
  resultId: IdSchema,
  steps: z.array(HealedStepSchema).min(1),
  createdAt: TimestampSchema,
});
export type PendingHeal = z.infer<typeof PendingHealSchema>;

/** A fingerprint captured for one step of a passing result (SPEC §5.2). */
export interface ResultFingerprint {
  readonly stepIndex: number;
  readonly fingerprint: ElementFingerprint;
}

/** A finished test as handed to {@link SpecStore.recordResult}; text has passed the redactor. */
export interface ResultInput {
  readonly status: TestResultStatus;
  /** 2 when a flaky retry ran (SPEC §9.1); defaults to 1. */
  readonly attempts?: number;
  readonly durationMs: number | null;
  readonly failedStepIndex: number | null;
  readonly errorMessage: string | null;
  readonly actionHistory: readonly unknown[];
  /** Steps healed during this result (SPEC §9.2); empty or absent when nothing was healed. */
  readonly healedSteps?: readonly HealedStep[];
}

/** What a run should do with a heal it reported. */
export type HealRouting =
  /** Stored as the spec's pending heal; the result is "passed with heal (pending approval)". */
  | { readonly kind: 'pending'; readonly pendingHeal: PendingHeal }
  /** `llm`/`adaptive` spec created in this run: the healed locators became a revision directly. */
  | { readonly kind: 'revision'; readonly revisionId: string; readonly revision: number };

/** A kept spec ready to schedule, at its current revision. */
export interface KeptSpec {
  readonly specId: string;
  readonly slug: string;
  readonly origin: SpecOrigin;
  readonly revisionId: string;
  readonly revision: number;
  readonly spec: TestSpec;
  /** When the spec was last moved to `kept`; null if no status change was recorded. */
  readonly keptAt: number | null;
  readonly pendingHeal: PendingHeal | null;
}

/** What the generator and validator need to avoid duplicating an existing spec (SPEC §3.4). */
export interface SpecIdentity {
  readonly slug: string;
  readonly title: string;
  readonly steps: readonly Step[];
}

/** A spec revision with its parsed TestSpec. */
export interface StoredRevision {
  readonly id: string;
  readonly specId: string;
  readonly revision: number;
  readonly spec: TestSpec;
  readonly reason: SpecRevisionReason;
  readonly createdRunId: string | null;
  readonly createdAt: number;
}
