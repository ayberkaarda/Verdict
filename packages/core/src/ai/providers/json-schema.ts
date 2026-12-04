// JSON Schemas on the wire. The schema generated from the LLM-facing Zod schema describes the
// answer completely, but vendors that enforce a schema with constrained decoding accept only a
// subset of JSON Schema: OpenAI's strict mode requires every property and `additionalProperties:
// false`, and refuses keywords such as `oneOf` or `maxLength`; Anthropic's structured outputs
// refuse numeric bounds, string lengths and most array bounds. Each vendor gets its own wire
// schema; a dropped constraint is kept as a description hint, and the caller still validates the
// decoded value with the original Zod schema. Where OpenAI forces an optional field to be present
// as `null`, {@link NullOptionalFilter} removes those members from the streamed text again, so the
// original Zod schema accepts what the model produced.
import type { ChatMessage } from '../provider.js';

export type JsonSchema = Readonly<Record<string, unknown>>;

/** What the adapters need from a Zod schema: Zod 4's `toJSONSchema()`. */
export interface JsonSchemaSource {
  toJSONSchema(): unknown;
}

/**
 * The JSON Schema generated from the LLM-facing Zod schema. A Zod 4 schema's `toJSONSchema()` is
 * `z.toJSONSchema(schema)`; the `$schema` dialect marker is dropped because some servers refuse
 * keywords they do not know at the top level. Used as is where nothing enforces a vendor subset
 * (the schema in a prompt, Ollama's `format`, a forced tool's `input_schema`).
 */
export function toProviderJsonSchema(schema: JsonSchemaSource): JsonSchema {
  const generated = schema.toJSONSchema() as Record<string, unknown>;
  return Object.fromEntries(Object.entries(generated).filter(([key]) => key !== '$schema'));
}

type Mutable = Record<string, unknown>;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Regex features neither vendor's constrained decoder supports. */
const UNSUPPORTED_REGEX = /\(\?[=!<]|\\[1-9]|\\[bB]/;

/** Whether a subschema accepts `null`. */
function acceptsNull(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  const type = schema['type'];
  if (type === 'null' || (Array.isArray(type) && type.includes('null'))) return true;
  if (schema['const'] === null) return true;
  const values = schema['enum'];
  if (Array.isArray(values) && values.includes(null)) return true;
  for (const key of ['anyOf', 'oneOf']) {
    const list = schema[key];
    if (Array.isArray(list) && list.some(acceptsNull)) return true;
  }
  return false;
}

interface Dialect {
  /** Keywords kept as they are; any other keyword is dropped (constraints become hints). */
  readonly keep: ReadonlySet<string>;
  /** Make every property required, optional ones nullable (OpenAI strict). */
  readonly allRequired: boolean;
  /** Drop `minItems` above 1 (Anthropic supports only 0 and 1). */
  readonly minItemsUpToOne: boolean;
}

/** Keywords that only document a schema; dropped without a hint. */
const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'examples', 'default', 'readOnly']);

const OPENAI_DIALECT: Dialect = {
  keep: new Set([
    'type',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'enum',
    'const',
    'anyOf',
    '$ref',
    '$defs',
    'description',
    'title',
    'pattern',
    'format',
    'multipleOf',
    'maximum',
    'exclusiveMaximum',
    'minimum',
    'exclusiveMinimum',
    'minItems',
    'maxItems',
  ]),
  allRequired: true,
  minItemsUpToOne: false,
};

const ANTHROPIC_FORMATS = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'uri',
  'ipv4',
  'ipv6',
  'uuid',
]);

const ANTHROPIC_DIALECT: Dialect = {
  keep: new Set([
    'type',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'enum',
    'const',
    'anyOf',
    '$ref',
    '$defs',
    'definitions',
    'description',
    'title',
    'pattern',
    'format',
    'minItems',
  ]),
  allRequired: false,
  minItemsUpToOne: true,
};

function convert(schema: unknown, dialect: Dialect): unknown {
  if (!isRecord(schema)) return schema;
  const out: Mutable = {};
  const hints: Mutable = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'oneOf' || key === 'anyOf') {
      // `oneOf` becomes `anyOf`: the branches of a discriminated union are disjoint anyway.
      const list: readonly unknown[] = Array.isArray(value) ? value : [];
      const branches = list.map((item) => convert(item, dialect));
      const before: readonly unknown[] = Array.isArray(out['anyOf']) ? out['anyOf'] : [];
      out['anyOf'] = [...before, ...branches];
      continue;
    }
    if (key === 'properties' && isRecord(value)) {
      out['properties'] = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [name, convert(sub, dialect)]),
      );
      continue;
    }
    if ((key === '$defs' || key === 'definitions') && isRecord(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [name, convert(sub, dialect)]),
      );
      continue;
    }
    if (key === 'items') {
      out['items'] = convert(value, dialect);
      continue;
    }
    if (ANNOTATIONS.has(key)) continue;
    const supported =
      dialect.keep.has(key) &&
      !(key === 'pattern' && typeof value === 'string' && UNSUPPORTED_REGEX.test(value)) &&
      !(
        key === 'format' &&
        dialect === ANTHROPIC_DIALECT &&
        !(typeof value === 'string' && ANTHROPIC_FORMATS.has(value))
      ) &&
      !(key === 'minItems' && dialect.minItemsUpToOne && typeof value === 'number' && value > 1) &&
      !(key === 'additionalProperties' && value !== false);
    if (supported) out[key] = value;
    else if (key !== 'additionalProperties') hints[key] = value;
  }
  if (dialect.minItemsUpToOne && 'minItems' in hints) out['minItems'] = 1;
  const isObject = out['type'] === 'object' || out['properties'] !== undefined;
  if (isObject) {
    out['additionalProperties'] = false;
    const properties = isRecord(out['properties']) ? out['properties'] : {};
    if (dialect.allRequired) {
      const required = new Set(Array.isArray(schema['required']) ? schema['required'] : []);
      const props: Mutable = {};
      for (const [name, sub] of Object.entries(properties)) {
        props[name] = required.has(name) || acceptsNull(sub) ? sub : nullable(sub);
      }
      out['properties'] = props;
      out['required'] = Object.keys(props);
    }
  }
  if (Object.keys(hints).length > 0) {
    const hint = `Constraints: ${JSON.stringify(hints)}`;
    const description = out['description'];
    out['description'] = typeof description === 'string' ? `${description} (${hint})` : hint;
  }
  // Anthropic refuses `anyOf` next to `type`/`properties`; move them into every branch.
  if (dialect === ANTHROPIC_DIALECT && Array.isArray(out['anyOf'])) {
    const stay = new Set(['anyOf', 'description', 'title', '$defs']);
    const shared = Object.entries(out).filter(([key]) => !stay.has(key));
    if (shared.length > 0) {
      const hoisted = Object.fromEntries(shared);
      const kept: Mutable = Object.fromEntries(
        Object.entries(out).filter(([key]) => stay.has(key)),
      );
      kept['anyOf'] = (out['anyOf'] as unknown[]).map((branch) =>
        isRecord(branch) ? { ...hoisted, ...branch } : branch,
      );
      return kept;
    }
  }
  return out;
}

function nullable(schema: unknown): unknown {
  if (!isRecord(schema)) return { anyOf: [schema, { type: 'null' }] };
  const { description, ...rest } = schema;
  const branches =
    Array.isArray(rest['anyOf']) && Object.keys(rest).length === 1
      ? [...(rest['anyOf'] as unknown[]), { type: 'null' }]
      : [rest, { type: 'null' }];
  return description === undefined ? { anyOf: branches } : { description, anyOf: branches };
}

/**
 * The schema for OpenAI structured outputs in strict mode: every object closed and every property
 * required (optional ones nullable), `oneOf` as `anyOf`, unsupported keywords dropped into the
 * description.
 */
export function openAiStrictSchema(schema: JsonSchema): JsonSchema {
  return convert(schema, OPENAI_DIALECT) as JsonSchema;
}

/**
 * The schema for Anthropic structured outputs (`output_config.format`): no numeric bounds, string
 * lengths or array bounds beyond `minItems` 1, no `oneOf`, and objects closed.
 */
export function anthropicOutputSchema(schema: JsonSchema): JsonSchema {
  return convert(schema, ANTHROPIC_DIALECT) as JsonSchema;
}

/**
 * Property names that {@link openAiStrictSchema} made nullable and that never accept `null` in the
 * original schema, so a `null` member with that name only satisfies the wire schema and must be
 * dropped before the original schema validates the value.
 */
export function strippableNullKeys(schema: JsonSchema): ReadonlySet<string> {
  const optional = new Set<string>();
  const keepNull = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node)) return;
    const properties = node['properties'];
    if (isRecord(properties)) {
      const required = new Set(Array.isArray(node['required']) ? node['required'] : []);
      for (const [name, sub] of Object.entries(properties)) {
        if (acceptsNull(sub)) keepNull.add(name);
        else if (!required.has(name)) optional.add(name);
      }
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(schema);
  return new Set([...optional].filter((name) => !keepNull.has(name)));
}

interface Frame {
  readonly kind: 'object' | 'array';
  /** Object: `key` → `colon` → `value` → `after`; array: `value` → `after`. */
  state: 'key' | 'colon' | 'value' | 'after';
  /** Members written out so far (objects), to know whether a separator is needed. */
  written: number;
}

/**
 * Removes `"key": null` members for the given keys from streamed JSON text, in one pass and with
 * only the current member's prefix held back. Text that is not valid JSON passes through as it is.
 */
export class NullOptionalFilter {
  readonly #keys: ReadonlySet<string>;
  readonly #stack: Frame[] = [];
  /** Held-back text of the member being decided, or `null` when nothing is held. */
  #held: string | null = null;
  #inString = false;
  #escape = false;
  #stringIsKey = false;
  #key = '';
  #candidate = false;
  #nullSeen = '';
  #inScalar = false;

  constructor(keys: ReadonlySet<string>) {
    this.#keys = keys;
  }

  push(text: string): string {
    let out = '';
    const write = (value: string): void => {
      if (this.#held === null) out += value;
      else this.#held += value;
    };
    const flush = (): void => {
      if (this.#held !== null) out += this.#held;
      this.#held = null;
      this.#candidate = false;
    };
    const valueDone = (): void => {
      const top = this.#stack.at(-1);
      if (top === undefined) return;
      top.state = 'after';
      top.written += 1;
    };
    for (const c of text) {
      if (this.#inString) {
        write(c);
        if (this.#escape) {
          this.#escape = false;
          if (this.#stringIsKey) this.#key += c;
        } else if (c === '\\') {
          this.#escape = true;
          if (this.#stringIsKey) this.#key += c;
        } else if (c === '"') {
          this.#inString = false;
          if (this.#stringIsKey) {
            const top = this.#stack.at(-1);
            if (top !== undefined) top.state = 'colon';
            this.#candidate = this.#keys.has(decodeKey(this.#key));
            if (!this.#candidate) flush();
          } else {
            valueDone();
          }
        } else if (this.#stringIsKey) {
          this.#key += c;
        }
        continue;
      }
      const top = this.#stack.at(-1);
      if (this.#candidate && top?.state === 'value' && this.#held !== null) {
        if (this.#nullSeen === '' && /\s/.test(c)) {
          this.#held += c;
          continue;
        }
        const seen = this.#nullSeen + c;
        if ('null'.startsWith(seen)) {
          if (seen === 'null') {
            // Drop the whole member; the object's separator logic sees no member written.
            this.#held = null;
            this.#candidate = false;
            this.#nullSeen = '';
            top.state = 'after';
          } else {
            this.#nullSeen = seen;
          }
          continue;
        }
        // Not a null after all: write what was held and handle `c` as usual.
        const partial = this.#nullSeen;
        this.#nullSeen = '';
        flush();
        if (partial !== '') {
          out += partial;
          this.#inScalar = true;
        }
      }
      if (this.#inScalar) {
        if (c === ',' || c === '}' || c === ']' || /\s/.test(c)) {
          this.#inScalar = false;
          valueDone();
        } else {
          out += c;
          continue;
        }
      }
      const frame = this.#stack.at(-1);
      if (/\s/.test(c)) {
        write(c);
      } else if (c === '{' || c === '[') {
        flush();
        out += c;
        this.#stack.push(
          c === '{'
            ? { kind: 'object', state: 'key', written: 0 }
            : { kind: 'array', state: 'value', written: 0 },
        );
      } else if (c === '}' || c === ']') {
        flush();
        out += c;
        this.#stack.pop();
        valueDone();
      } else if (c === ',') {
        if (frame?.kind === 'object') {
          // The separator is written only together with the next member that is kept.
          this.#held = frame.written > 0 ? ',' : '';
          frame.state = 'key';
        } else {
          out += c;
          if (frame !== undefined) frame.state = 'value';
        }
      } else if (c === ':') {
        write(c);
        if (frame !== undefined) frame.state = 'value';
      } else if (c === '"') {
        if (frame?.kind === 'object' && frame.state === 'key') {
          this.#held ??= '';
          this.#held += c;
          this.#stringIsKey = true;
          this.#key = '';
        } else {
          flush();
          out += c;
          this.#stringIsKey = false;
        }
        this.#inString = true;
      } else {
        flush();
        out += c;
        this.#inScalar = true;
      }
    }
    return out;
  }

  /** Whatever is still held back (only for truncated input). */
  end(): string {
    const rest = (this.#held ?? '') + this.#nullSeen;
    this.#held = null;
    this.#nullSeen = '';
    return rest;
  }
}

function decodeKey(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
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
