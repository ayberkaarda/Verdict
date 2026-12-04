import { z } from 'zod';
import { IdSchema } from './entities.js';
import { TestResultStatusSchema } from './enums.js';

// Regression memory (SPEC §3.4, §5.2, §6, §9.2): the shape of a recorded locator fingerprint and
// of the History diff between two runs.

/** Longest text kept per fingerprint field (the DSL's locator text limit). */
const FingerprintText = z.string().max(120).nullable();

/**
 * What the runner saw of the element a locator resolved to in a passing test (SPEC §5.2). Every
 * identifier is independent of the others, so self-heal (SPEC §9.2) can look the element up again
 * by one identifier and confirm it by another. `null` means the element has no such identifier.
 * `role` is the ARIA role as the browser computes it, which may be outside the DSL's role enum.
 * Texts are whitespace-collapsed and have passed the redactor (SPEC §11.1).
 */
export const ElementFingerprintSchema = z.object({
  role: FingerprintText,
  /** Accessible name. */
  name: FingerprintText,
  testId: FingerprintText,
  /** Associated label text (`<label>`, `aria-labelledby` or `aria-label`). */
  label: FingerprintText,
  placeholder: FingerprintText,
  /** `type` of an `<input>`; null for other elements. */
  inputType: FingerprintText,
  /** `name` attribute of a form control. */
  inputName: FingerprintText,
  /** Nearest preceding heading, or the closest named landmark. */
  nearbyText: FingerprintText,
  /** Lower-case tag name. */
  tag: z.string().max(40),
});
export type ElementFingerprint = z.infer<typeof ElementFingerprintSchema>;

/** What one run executed for one spec, as shown by History. */
export const RunSpecOutcomeSchema = z.object({
  resultId: IdSchema,
  /** The immutable revision that run executed (SPEC §6). */
  specRevisionId: IdSchema,
  revision: z.int().positive(),
  status: TestResultStatusSchema,
  healed: z.boolean(),
});
export type RunSpecOutcome = z.infer<typeof RunSpecOutcomeSchema>;

/** One spec in a History diff. Identity is the spec id; the slug is for display. */
export const HistoryDiffEntrySchema = z.object({
  specId: IdSchema,
  slug: z.string(),
  /** Outcome in the earlier run; null when the spec did not run there. */
  before: RunSpecOutcomeSchema.nullable(),
  /** Outcome in the later run; null when the spec did not run there. */
  after: RunSpecOutcomeSchema.nullable(),
});
export type HistoryDiffEntry = z.infer<typeof HistoryDiffEntrySchema>;

/**
 * Difference between two runs of one project (SPEC §3.4). Each list holds a spec at most once and
 * is sorted by slug; a spec can appear in `fixed` and `newlyFlaky` at the same time (it failed
 * before and passed on retry now).
 */
export const HistoryDiffSchema = z.object({
  beforeRunId: IdSchema,
  afterRunId: IdSchema,
  /** Failed (or timed out) before, passed or flaky now. */
  fixed: z.array(HistoryDiffEntrySchema),
  /** Failed (or timed out) now; passed, was flaky, was skipped or did not run before. */
  newFailures: z.array(HistoryDiffEntrySchema),
  /** Failed (or timed out) in both runs. */
  stillFailing: z.array(HistoryDiffEntrySchema),
  /** Flaky now and not flaky before. */
  newlyFlaky: z.array(HistoryDiffEntrySchema),
});
export type HistoryDiff = z.infer<typeof HistoryDiffSchema>;
