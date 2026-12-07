// The LLM-facing verdict schema of the scanner verifier (SPEC §7).
import { z } from 'zod';
import { toProviderJsonSchema, type JsonSchema } from '../../ai/providers/json-schema.js';

/** What the verifier model returns for one candidate. */
export const LlmVerificationSchema = z.object({
  verdict: z.enum(['vulnerable', 'not_vulnerable', 'uncertain']),
  /** How sure the model is of its verdict. */
  confidence: z.number().min(0).max(1),
  rationale: z.string().max(400),
  /** Lines of the shown excerpt that decided the verdict. */
  lines: z.array(z.number().int().min(1)).max(5).optional(),
});
export type LlmVerification = z.infer<typeof LlmVerificationSchema>;

/** The schema name sent as `json_schema.name` / the forced tool name. */
export const VERIFICATION_SCHEMA_NAME = 'verdict_verify_finding';

/** Output budget of one verify call. */
export const VERIFY_MAX_OUTPUT_TOKENS = 512;

/** The generated JSON Schema of {@link LlmVerificationSchema}. */
export function verificationJsonSchema(): JsonSchema {
  return toProviderJsonSchema(LlmVerificationSchema);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses the complete answer of a verify call. A `"lines": null` member (the nullable form a
 * strict wire schema forces for the optional field) is read as no lines; anything else that does
 * not match the schema is `null`.
 */
export function parseVerification(text: string): LlmVerification | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (isRecord(value) && value['lines'] === null) {
    value = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'lines'));
  }
  const parsed = LlmVerificationSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
