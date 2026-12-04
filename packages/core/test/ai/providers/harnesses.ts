import { GotoStepSchema } from '@verdict/shared';
import { CapabilityTable } from '../../../src/ai/capabilities.js';
import type {
  AIProvider,
  ChatMessage,
  StructuredRequest,
  StructuredStream,
  TokenUsage,
} from '../../../src/ai/provider.js';
import {
  AnthropicProvider,
  OllamaProvider,
  OpenAICompatibleProvider,
  STRUCTURED_TOOL_DESCRIPTION,
  openAiStrictSchema,
  toProviderJsonSchema,
  type ApiKeyGetter,
  type JsonSchema,
  type ProviderHttpClient,
} from '../../../src/ai/providers/index.js';
import { StreamingJsonParser } from '../../../src/ai/streaming-json-parser.js';
import { fixture, json, type MockServer } from './mock-server.js';

// One harness per adapter: how to build it against the mock, where it streams from, the recorded
// answers it replays, and the exact request body it must send.

/** The generator's `{ "specs": [...] }` shape, composed from shared DSL schemas. */
export const SpecBatchSchema = GotoStepSchema.pick({}).extend({ specs: GotoStepSchema.array() });
export const BATCH_JSON_SCHEMA = toProviderJsonSchema(SpecBatchSchema);

export const SEEDED_KEY = 'sk-test-SEEDED-0123456789abcdef';

export const MESSAGES: readonly ChatMessage[] = [
  { role: 'system', content: 'You write end-to-end test specs for a web app.' },
  { role: 'user', content: 'Routes: /, /about, /contact' },
];

export const FULL_DOCUMENT =
  '{"specs":[{"action":"goto","path":"/"},{"action":"goto","path":"/about"},{"action":"goto","path":"/contact"}]}';

export interface BuildOptions {
  readonly http: ProviderHttpClient;
  readonly origin: string;
  readonly getApiKey?: ApiKeyGetter;
  readonly capabilities?: CapabilityTable;
}

export interface ProviderHarness {
  readonly name: string;
  readonly model: string;
  /** `METHOD /path` of the streaming endpoint. */
  readonly streamRoute: string;
  readonly contentType: string;
  readonly streamFixture: string;
  readonly noUsageFixture: string;
  readonly usage: TokenUsage;
  readonly modelsRoute: string;
  readonly expectedModels: readonly string[];
  /** Header that carries the key, and its expected value. */
  readonly authHeader: string;
  authValue(key: string): string;
  readonly extraHeaders: Readonly<Record<string, string>>;
  build(options: BuildOptions): AIProvider;
  expectedBody(schema: JsonSchema): unknown;
  routeModels(server: MockServer): void;
}

export const HARNESSES: readonly ProviderHarness[] = [
  {
    name: 'OllamaProvider',
    model: 'qwen2.5-coder:7b',
    streamRoute: 'POST /api/chat',
    contentType: 'application/x-ndjson',
    streamFixture: 'ollama/chat.ndjson',
    noUsageFixture: 'ollama/chat-no-usage.ndjson',
    usage: { inputTokens: 412, outputTokens: 58, generationNs: 1_450_000_000 },
    modelsRoute: 'GET /api/tags',
    expectedModels: ['qwen2.5-coder:7b', 'gpt-oss:120b-cloud', 'deepseek-v3.1:671b'],
    authHeader: 'authorization',
    authValue: (key) => `Bearer ${key}`,
    extraHeaders: {},
    build: (o) =>
      new OllamaProvider({
        http: o.http,
        baseUrl: o.origin,
        profile: { id: 'ollama', kind: 'ollama' },
        ...(o.getApiKey === undefined ? {} : { getApiKey: o.getApiKey }),
        ...(o.capabilities === undefined ? {} : { capabilities: o.capabilities }),
      }),
    expectedBody: (schema) => ({
      model: 'qwen2.5-coder:7b',
      messages: MESSAGES,
      stream: true,
      format: schema,
      options: { temperature: 0, num_predict: 4096 },
      keep_alive: '10m',
    }),
    routeModels: (server) => {
      server.route('GET /api/tags', json(fixture('ollama/tags.json')));
    },
  },
  {
    name: 'OpenAICompatibleProvider',
    model: 'qwen2.5-coder-7b-instruct',
    streamRoute: 'POST /v1/chat/completions',
    contentType: 'text/event-stream',
    streamFixture: 'openai/chat.sse',
    noUsageFixture: 'openai/chat-no-usage.sse',
    usage: { inputTokens: 388, outputTokens: 52, generationNs: null },
    modelsRoute: 'GET /v1/models',
    expectedModels: ['qwen2.5-coder-7b-instruct', 'text-embedding-nomic-embed-text-v1.5'],
    authHeader: 'authorization',
    authValue: (key) => `Bearer ${key}`,
    extraHeaders: {},
    build: (o) =>
      new OpenAICompatibleProvider({
        http: o.http,
        baseUrl: `${o.origin}/v1`,
        profile: { id: 'lmstudio', kind: 'lmstudio' },
        ...(o.getApiKey === undefined ? {} : { getApiKey: o.getApiKey }),
        ...(o.capabilities === undefined ? {} : { capabilities: o.capabilities }),
      }),
    expectedBody: (schema) => ({
      model: 'qwen2.5-coder-7b-instruct',
      messages: MESSAGES,
      stream: true,
      temperature: 0,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'verdict_generate', strict: true, schema: openAiStrictSchema(schema) },
      },
      stream_options: { include_usage: true },
      max_tokens: 4096,
    }),
    routeModels: (server) => {
      server.route('GET /v1/models', json(fixture('openai/models.json')));
    },
  },
  {
    name: 'AnthropicProvider',
    model: 'claude-haiku-4-5',
    streamRoute: 'POST /v1/messages',
    contentType: 'text/event-stream',
    streamFixture: 'anthropic/messages-tool.sse',
    noUsageFixture: 'anthropic/messages-tool-no-usage.sse',
    usage: { inputTokens: 512, outputTokens: 61, generationNs: null },
    modelsRoute: 'GET /v1/models',
    expectedModels: [
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-haiku-4-5',
    ],
    authHeader: 'x-api-key',
    authValue: (key) => key,
    extraHeaders: { 'anthropic-version': '2023-06-01' },
    build: (o) =>
      new AnthropicProvider({
        http: o.http,
        baseUrl: o.origin,
        profile: { id: 'anthropic', kind: 'anthropic' },
        ...(o.getApiKey === undefined ? {} : { getApiKey: o.getApiKey }),
        ...(o.capabilities === undefined ? {} : { capabilities: o.capabilities }),
      }),
    expectedBody: (schema) => ({
      model: 'claude-haiku-4-5',
      system: MESSAGES[0]?.content,
      messages: [MESSAGES[1]],
      max_tokens: 4096,
      stream: true,
      temperature: 0,
      tools: [
        {
          name: 'verdict_generate',
          description: STRUCTURED_TOOL_DESCRIPTION,
          input_schema: schema,
          eager_input_streaming: true,
        },
      ],
      tool_choice: { type: 'tool', name: 'verdict_generate' },
    }),
    routeModels: (server) => {
      server.route('GET /v1/models', [
        json(fixture('anthropic/models-page-1.json')),
        json(fixture('anthropic/models-page-2.json')),
      ]);
    },
  },
];

export interface RequestOverrides {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly idleTimeoutMs?: number;
  readonly model?: string;
}

export function generateRequest(
  model: string,
  overrides: RequestOverrides = {},
): StructuredRequest<unknown> {
  return {
    purpose: 'generate',
    model: overrides.model ?? model,
    messages: MESSAGES,
    schemaName: 'verdict_generate',
    schema: SpecBatchSchema,
    maxOutputTokens: 4096,
    signal: overrides.signal ?? new AbortController().signal,
    deadlineMs: overrides.deadlineMs ?? 10_000,
    idleTimeoutMs: overrides.idleTimeoutMs ?? 2_000,
  };
}

export interface Consumed {
  readonly text: string;
  readonly chunkCount: number;
  /** Elements the incremental parser emitted that also validate with Zod. */
  readonly elements: unknown[];
  readonly error: unknown;
}

/** Reads a stream the way the generator does: chunks into the incremental parser, then Zod. */
export async function consume(
  stream: StructuredStream,
  onElement?: (element: unknown, index: number) => void,
): Promise<Consumed> {
  const parser = new StreamingJsonParser({ key: 'specs' });
  const elements: unknown[] = [];
  let text = '';
  let chunkCount = 0;
  let error: unknown = null;
  try {
    for await (const chunk of stream.chunks) {
      text += chunk.text;
      chunkCount += 1;
      for (const value of parser.push(chunk.text)) {
        const parsed = GotoStepSchema.safeParse(value);
        if (parsed.success) {
          elements.push(parsed.data);
          onElement?.(parsed.data, elements.length - 1);
        }
      }
    }
  } catch (caught) {
    error = caught;
  }
  return { text, chunkCount, elements, error };
}

export const THREE_ELEMENTS = [
  { action: 'goto', path: '/' },
  { action: 'goto', path: '/about' },
  { action: 'goto', path: '/contact' },
];

/** A key getter bound to one origin, as the key binding store would provide it. */
export function boundKey(origin: string, key: string): ApiKeyGetter & { calls: string[] } {
  const calls: string[] = [];
  const getter = (requested: string): string | null => {
    calls.push(requested);
    return requested === origin ? key : null;
  };
  return Object.assign(getter, { calls });
}
