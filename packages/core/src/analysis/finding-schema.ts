// The LLM-facing finding schema (SPEC §8.4). Observations are facts, each tied to evidence IDs from
// the failure bundle; the hypothesis is the root-cause claim, kept apart from the facts. Nothing in
// a draft is trusted: the FindingCritic verifies files, evidence and the patch before it is stored.
import { z } from 'zod';
import { FindingCategorySchema, ObservationSchema, SeveritySchema } from '@verdict/shared';
import { toProviderJsonSchema, type JsonSchema } from '../ai/providers/json-schema.js';

/** One fact tied to between one and five evidence IDs present in the bundle. */
export const LlmObservationSchema = ObservationSchema;
export type LlmObservation = z.infer<typeof LlmObservationSchema>;

/** What the analyzer model returns for one failure group. */
export const LlmFindingSchema = z.object({
  title: z.string().max(100),
  severity: SeveritySchema,
  confidence: z.number().min(0).max(1),
  category: FindingCategorySchema,
  observations: z.array(LlmObservationSchema).min(1).max(8),
  hypothesis: z.string().max(600),
  affectedFiles: z.array(z.string()).max(5),
  recommendation: z.string().max(600),
  /** Unified diff; never applied automatically. */
  patch: z.string().max(3000).optional(),
  reproductionSteps: z.array(z.string().max(200)).max(10),
});

/**
 * A finding before the critic has checked it: the model's validated answer, or the analyzer's
 * deterministic fallback (which may carry no observation when the bundle has no evidence).
 */
export interface FindingDraft {
  readonly title: string;
  readonly severity: z.infer<typeof SeveritySchema>;
  readonly confidence: number;
  readonly category: z.infer<typeof FindingCategorySchema>;
  readonly observations: readonly LlmObservation[];
  readonly hypothesis: string;
  readonly affectedFiles: readonly string[];
  readonly recommendation: string;
  readonly patch?: string;
  readonly reproductionSteps: readonly string[];
}

/** The schema name sent as `json_schema.name` / the forced tool name. */
export const FINDING_SCHEMA_NAME = 'verdict_analyze_failure';

/**
 * The generated JSON Schema of {@link LlmFindingSchema}, without its `$schema` marker. Adapters
 * derive their vendor wire forms (OpenAI strict, Anthropic native output) from this same value.
 */
export function findingJsonSchema(): JsonSchema {
  return toProviderJsonSchema(LlmFindingSchema);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses the complete answer of an analyze call. A `"patch": null` member (the nullable form a
 * strict wire schema forces for the optional field) is read as no patch; anything else that does
 * not match the schema is `null`.
 */
export function parseFindingDraft(text: string): FindingDraft | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (isRecord(value) && value['patch'] === null) {
    value = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'patch'));
  }
  const parsed = LlmFindingSchema.safeParse(value);
  if (!parsed.success) return null;
  const { patch, ...draft } = parsed.data;
  return patch === undefined || patch.trim() === '' ? draft : { ...draft, patch };
}
