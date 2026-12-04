import type { ChatMessage } from '../provider.js';

export type JsonSchema = Readonly<Record<string, unknown>>;

/** What the adapters need from a Zod schema: Zod 4's `toJSONSchema()`. */
export interface JsonSchemaSource {
  toJSONSchema(): unknown;
}

/**
 * The JSON Schema sent to a provider, generated from the LLM-facing Zod schema. A Zod 4 schema's
 * `toJSONSchema()` is `z.toJSONSchema(schema)`; the `$schema` dialect marker is dropped because
 * some servers refuse keywords they do not know at the top level.
 */
export function toProviderJsonSchema(schema: JsonSchemaSource): JsonSchema {
  const generated = schema.toJSONSchema() as Record<string, unknown>;
  return Object.fromEntries(Object.entries(generated).filter(([key]) => key !== '$schema'));
}

/** The instruction that carries the schema when the server cannot enforce it. */
export function schemaInstruction(schema: JsonSchema): string {
  return (
    'Respond with a single JSON object and nothing else: no prose and no code fences. ' +
    `The JSON object must match this JSON Schema:\n${JSON.stringify(schema)}`
  );
}

/** Appends the schema instruction to the first system message, or adds a system message. */
export function withSchemaInSystemPrompt(
  messages: readonly ChatMessage[],
  schema: JsonSchema,
): ChatMessage[] {
  const instruction = schemaInstruction(schema);
  const index = messages.findIndex((message) => message.role === 'system');
  if (index === -1) return [{ role: 'system', content: instruction }, ...messages];
  return messages.map((message, i) =>
    i === index ? { role: 'system', content: `${message.content}\n\n${instruction}` } : message,
  );
}
