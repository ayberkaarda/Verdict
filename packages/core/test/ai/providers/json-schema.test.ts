import { LlmTestSpecSchema } from '@verdict/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CapabilityTable } from '../../../src/ai/capabilities.js';
import {
  AnthropicProvider,
  NullOptionalFilter,
  OpenAICompatibleProvider,
  anthropicOutputSchema,
  openAiStrictSchema,
  strippableNullKeys,
  toProviderJsonSchema,
  type JsonSchema,
} from '../../../src/ai/providers/index.js';
import type { SafeHttpClient } from '../../../src/network/safe-http-client.js';
import { consume, generateRequest } from './harnesses.js';
import { json, loopbackClient, replay, startMockServer, type MockServer } from './mock-server.js';

// The generator's batch schema, built from the shared LLM-facing DSL.
const GeneratorBatch = z.object({ specs: z.array(LlmTestSpecSchema) });
const WIRE = toProviderJsonSchema(GeneratorBatch);

type Node = Readonly<Record<string, unknown>>;

/** Every subschema of a JSON Schema, with the keyword path that leads to it. */
function walk(schema: unknown, visit: (node: Node, path: string) => void, path = '#'): void {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return;
  const node = schema as Node;
  visit(node, path);
  const properties = node['properties'];
  if (typeof properties === 'object' && properties !== null) {
    for (const [key, value] of Object.entries(properties)) {
      walk(value, visit, `${path}/properties/${key}`);
    }
  }
  for (const key of ['items', 'additionalProperties', 'not'])
    walk(node[key], visit, `${path}/${key}`);
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const list = node[key];
    if (Array.isArray(list)) {
      list.forEach((item, i) => {
        walk(item, visit, `${path}/${key}/${String(i)}`);
      });
    }
  }
  const defs = node['$defs'];
  if (typeof defs === 'object' && defs !== null) {
    for (const [key, value] of Object.entries(defs)) walk(value, visit, `${path}/$defs/${key}`);
  }
}

// OpenAI structured outputs, strict mode: supported keywords per the "Supported schemas" section.
const OPENAI_KEYWORDS = new Set([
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
]);

function openAiViolations(schema: JsonSchema): string[] {
  const problems: string[] = [];
  if (schema['type'] !== 'object' || 'anyOf' in schema) problems.push('#: root must be an object');
  walk(schema, (node, path) => {
    for (const key of Object.keys(node)) {
      if (!OPENAI_KEYWORDS.has(key)) problems.push(`${path}: unsupported keyword ${key}`);
    }
    const properties = node['properties'];
    const isObject = node['type'] === 'object' || properties !== undefined;
    if (!isObject) return;
    if (node['additionalProperties'] !== false) problems.push(`${path}: additionalProperties`);
    const keys = Object.keys(properties ?? {});
    const required = Array.isArray(node['required']) ? (node['required'] as string[]) : [];
    for (const key of keys) {
      if (!required.includes(key)) problems.push(`${path}: ${key} is not required`);
    }
  });
  return problems;
}

// Anthropic structured outputs: the documented "Not supported" list.
const ANTHROPIC_UNSUPPORTED = [
  'oneOf',
  'not',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'maxItems',
];

function anthropicViolations(schema: JsonSchema): string[] {
  const problems: string[] = [];
  walk(schema, (node, path) => {
    for (const key of ANTHROPIC_UNSUPPORTED) {
      if (key in node) problems.push(`${path}: unsupported keyword ${key}`);
    }
    const minItems = node['minItems'];
    if (minItems !== undefined && minItems !== 0 && minItems !== 1) {
      problems.push(`${path}: minItems ${JSON.stringify(minItems)}`);
    }
    const pattern = node['pattern'];
    if (typeof pattern === 'string' && /\(\?[=!<]|\\[1-9]|\\b|\\B/.test(pattern)) {
      problems.push(`${path}: unsupported regex ${pattern}`);
    }
    if ('anyOf' in node && ('type' in node || 'properties' in node)) {
      problems.push(`${path}: anyOf next to type/properties`);
    }
    const isObject = node['type'] === 'object' || node['properties'] !== undefined;
    if (isObject && node['additionalProperties'] !== false) {
      problems.push(`${path}: additionalProperties`);
    }
  });
  return problems;
}

describe('vendor wire schemas (finding 11)', () => {
  it('the generator schema as generated breaks both vendors rules', () => {
    expect(openAiViolations(WIRE).length).toBeGreaterThan(0);
    expect(anthropicViolations(WIRE).length).toBeGreaterThan(0);
  });

  it('meets the OpenAI strict-mode rules', () => {
    expect(openAiViolations(openAiStrictSchema(WIRE))).toEqual([]);
  });

  it('meets the Anthropic structured-output rules', () => {
    expect(anthropicViolations(anthropicOutputSchema(WIRE))).toEqual([]);
  });

  it('makes optional fields required and nullable for OpenAI, and only those are stripped', () => {
    const strict = openAiStrictSchema(WIRE);
    let roleLocator: Node | null = null;
    walk(strict, (node) => {
      const properties = node['properties'] as Record<string, Node> | undefined;
      if (properties?.['by']?.['const'] === 'role') roleLocator = node;
    });
    expect(roleLocator).not.toBeNull();
    const name = (roleLocator as unknown as { properties: { name: Node } }).properties.name;
    expect(JSON.stringify(name)).toContain('"null"');
    expect(strippableNullKeys(WIRE).has('name')).toBe(true);
    expect(strippableNullKeys(WIRE).has('path')).toBe(false);
  });

  it('keeps dropped constraints as description hints', () => {
    const strict = openAiStrictSchema(toProviderJsonSchema(z.object({ t: z.string().max(12) })));
    expect(JSON.stringify(strict)).toContain('maxLength');
    expect(strict).toMatchObject({ properties: { t: { type: 'string' } } });
    expect((strict['properties'] as Record<string, Node>)['t']).not.toHaveProperty('maxLength');
  });
});

describe('NullOptionalFilter', () => {
  const doc =
    '{"specs":[{"a":1,"name":null,"b":{"name":null},"c":[null,{"name" : null }]},{"name":null},{"name":"x","keep":null}]}';
  const expected = '{"specs":[{"a":1,"b":{},"c":[null,{}]},{},{"name":"x","keep":null}]}';

  it('drops null members of stripped keys wherever the stream is split', () => {
    for (let cut = 0; cut <= doc.length; cut += 1) {
      for (let second = cut; second <= doc.length; second += 7) {
        const filter = new NullOptionalFilter(new Set(['name']));
        const out =
          filter.push(doc.slice(0, cut)) +
          filter.push(doc.slice(cut, second)) +
          filter.push(doc.slice(second)) +
          filter.end();
        expect(JSON.parse(out)).toEqual(JSON.parse(expected));
      }
    }
  });

  it('leaves strings that look like members alone', () => {
    const filter = new NullOptionalFilter(new Set(['name']));
    const text = '{"t":"\\",\\"name\\":null","name":"null"}';
    expect(filter.push(text) + filter.end()).toBe(text);
  });
});

describe('adapters send the vendor schema and validate with Zod afterwards', () => {
  let server: MockServer;
  let http: SafeHttpClient;

  beforeEach(async () => {
    server = await startMockServer();
    http = loopbackClient(server.origin);
  });

  afterEach(async () => {
    await http.close();
    await server.close();
  });

  const spec = (target: unknown) => ({
    slug: 'open-menu',
    title: 'Open the menu',
    category: 'navigation',
    priority: 'p1',
    requiresAuth: false,
    steps: [
      { action: 'goto', path: '/' },
      { action: 'click', target },
    ],
  });

  function sse(document: string): string[] {
    const half = Math.floor(document.length / 2);
    return [
      ...[document.slice(0, half), document.slice(half)].map(
        (content) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
      ),
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ];
  }

  it('OpenAI strict mode: sends the strict schema and strips nulls the strict schema forced', async () => {
    const document = JSON.stringify({
      specs: [spec({ by: 'role', role: 'button', name: null })],
    });
    server.route(
      'POST /v1/chat/completions',
      replay({ contentType: 'text/event-stream', frames: sse(document) }),
    );
    const provider = new OpenAICompatibleProvider({
      http,
      baseUrl: `${server.origin}/v1`,
      profile: { id: 'openai', kind: 'openai' },
    });
    const result = await consume(
      provider.streamStructured({ ...generateRequest('gpt-4.1'), schema: GeneratorBatch }),
    );
    const body = JSON.parse(server.requests[0]?.body ?? '{}') as {
      response_format: { json_schema: { schema: JsonSchema; strict: boolean } };
    };
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema).toEqual(openAiStrictSchema(WIRE));
    expect(GeneratorBatch.parse(JSON.parse(result.text))).toEqual({
      specs: [spec({ by: 'role', role: 'button' })],
    });
  });

  it('does not disable strict mode for the model after a schema-specific rejection', async () => {
    server.route('POST /v1/chat/completions', [
      json(
        JSON.stringify({
          error: {
            message:
              "Invalid schema for response_format 'verdict_generate': In context=(), 'required' is required to be supplied",
            type: 'invalid_request_error',
            param: 'response_format',
          },
        }),
        400,
      ),
      replay({ contentType: 'text/event-stream', frames: sse('{"specs":[]}') }),
    ]);
    const capabilities = new CapabilityTable();
    const provider = new OpenAICompatibleProvider({
      http,
      baseUrl: `${server.origin}/v1`,
      profile: { id: 'custom', kind: 'custom' },
      capabilities,
    });
    const result = await consume(provider.streamStructured(generateRequest('m')));
    expect(result.error).toBeNull();
    expect(server.requests).toHaveLength(2);
    expect(
      capabilities.get({ id: 'custom', kind: 'custom' }, 'm').streamingStrictSchema,
    ).toBeNull();
  });

  it('Anthropic JSON output mode: sends the Anthropic-compatible schema', async () => {
    server.route(
      'POST /v1/messages',
      replay({
        contentType: 'text/event-stream',
        frames: [
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"specs":[]}' } })}\n\n`,
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ],
      }),
    );
    const provider = new AnthropicProvider({
      http,
      baseUrl: server.origin,
      profile: { id: 'anthropic', kind: 'anthropic' },
    });
    const result = await consume(
      provider.streamStructured({ ...generateRequest('claude-opus-5-5'), schema: GeneratorBatch }),
    );
    expect(result.error).toBeNull();
    const body = JSON.parse(server.requests[0]?.body ?? '{}') as {
      output_config: { format: { schema: JsonSchema } };
    };
    expect(body.output_config.format.schema).toEqual(anthropicOutputSchema(WIRE));
    expect(anthropicViolations(body.output_config.format.schema)).toEqual([]);
  });
});
