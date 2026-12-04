// Probes one local LLM server with the real planner and generator schemas, sent through the real
// adapter that `ProviderGate.createProvider` builds for a user-trusted custom profile. A recording
// transport under the gate sees every request the adapter sends (fallback retries included), so
// the probe can tell whether the strict JSON schema was accepted as sent.
import {
  CapabilityTable,
  classifyEndpoint,
  createProviderHttpClient,
  createRedactor,
  generateMaxOutputTokens,
  PLAN_MAX_OUTPUT_TOKENS,
  Planner,
  ProviderGate,
  SpecBatchSchema,
  SpecGenerator,
  TestPlanSchema,
  type AIProvider,
  type ChatMessage,
  type GateHttpClient,
  type LlmPurpose,
  type PlanningContext,
  type ProviderProfile,
  type StructuredRequest,
  type TestPlan,
  type TokenUsage,
} from '../../../packages/core/dist/index.js';
import { serverVersions, type ServerName, type Versions } from './versions.js';

/** Per-request deadline and idle timeout of a structured call (model loading included). */
export const REQUEST_TIMEOUT_MS = 120_000;
/** Deadline of model listing and version requests. */
const LIST_TIMEOUT_MS = 30_000;
const MAX_ERROR_CHARS = 160;

export interface ServerDefinition {
  readonly name: ServerName;
  readonly urlEnv: string;
  readonly modelEnv: string;
  readonly adapter: 'openai-compatible' | 'ollama';
}

export const SERVERS: readonly ServerDefinition[] = [
  {
    name: 'lmstudio',
    urlEnv: 'LMSTUDIO_URL',
    modelEnv: 'LMSTUDIO_MODEL',
    adapter: 'openai-compatible',
  },
  {
    name: 'llamacpp',
    urlEnv: 'LLAMACPP_URL',
    modelEnv: 'LLAMACPP_MODEL',
    adapter: 'openai-compatible',
  },
  { name: 'vllm', urlEnv: 'VLLM_URL', modelEnv: 'VLLM_MODEL', adapter: 'openai-compatible' },
  { name: 'ollama', urlEnv: 'OLLAMA_URL', modelEnv: 'OLLAMA_MODEL', adapter: 'ollama' },
];

export interface SchemaResult {
  readonly schemaName: string;
  /** A request carrying the schema got a 2xx answer (true), was rejected (false), or neither. */
  readonly jsonSchemaAccepted: boolean | null;
  /** Response formats sent, in order (`json_schema`, `json_object`, `format`, `none`). */
  readonly requests: readonly string[];
  readonly outputValidates: boolean;
  readonly usageReportedInStream: boolean | null;
  readonly usage: TokenUsage | null;
  readonly outputChars: number;
  readonly latencyMs: number;
  readonly error: string | null;
}

export interface NotConfiguredRow {
  readonly server: ServerName;
  readonly status: 'not configured';
}

export interface ProbedRow {
  readonly server: ServerName;
  readonly status: 'ok' | 'failed';
  readonly adapter: ServerDefinition['adapter'];
  readonly baseUrl: string;
  readonly model: string | null;
  readonly versions: Versions | null;
  readonly jsonSchemaAccepted: boolean | null;
  readonly outputValidates: { readonly plan: boolean | null; readonly generate: boolean | null };
  readonly usageReportedInStream: boolean | null;
  readonly schemas: { readonly plan: SchemaResult | null; readonly generate: SchemaResult | null };
  readonly errors: readonly string[];
}

export type ProbeRow = NotConfiguredRow | ProbedRow;

const redactor = createRedactor({});

/** A short, redacted error line; provider text never runs past {@link MAX_ERROR_CHARS}. */
export function shortError(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? `${error.code}: `
      : '';
  const message = error instanceof Error ? error.message : String(error);
  const line = redactor.redact(`${code}${message}`).replace(/\s+/g, ' ').trim();
  return line.length > MAX_ERROR_CHARS ? `${line.slice(0, MAX_ERROR_CHARS - 3)}...` : line;
}

/** The adapter's base URL; an OpenAI-compatible URL given without a path gets `/v1`. */
export function baseUrlOf(raw: string, adapter: ServerDefinition['adapter']): string {
  const url = new URL(raw.trim());
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path === '' && adapter === 'openai-compatible' ? '/v1' : path;
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/+$/, '');
}

// ---------------------------------------------------------------- recording transport

interface Exchange {
  readonly format: string;
  status: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The response format a structured request asked for. */
function formatOf(body: string | Uint8Array | undefined): string {
  if (body === undefined) return 'none';
  let value: unknown;
  try {
    value = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));
  } catch {
    return 'none';
  }
  if (!isRecord(value)) return 'none';
  const responseFormat = value['response_format'];
  if (isRecord(responseFormat) && typeof responseFormat['type'] === 'string') {
    return responseFormat['type'];
  }
  return isRecord(value['format']) ? 'format' : 'none';
}

class Recorder {
  exchanges: Exchange[] = [];

  wrap(inner: GateHttpClient): GateHttpClient {
    return {
      request: (req) => inner.request(req),
      stream: async (req) => {
        const exchange: Exchange = { format: formatOf(req.body), status: null };
        this.exchanges.push(exchange);
        const response = await inner.stream(req);
        exchange.status = response.status;
        return response;
      },
    };
  }
}

function schemaAccepted(exchanges: readonly Exchange[]): boolean | null {
  const carrying = exchanges.filter((e) => e.format === 'json_schema' || e.format === 'format');
  if (carrying.some((e) => e.status !== null && e.status >= 200 && e.status < 300)) return true;
  if (carrying.some((e) => e.status !== null && e.status >= 400 && e.status < 500)) return false;
  return null;
}

// ---------------------------------------------------------------- sample inputs

const SAMPLE_CONTEXT: PlanningContext = {
  mode: 'quick',
  maxTests: 3,
  projectName: 'sample-shop',
  routes: ['/', '/login', '/products', '/products/:id', '/cart', '/checkout'],
  pages: [
    { url: 'http://127.0.0.1:5173/', title: 'Sample Shop', status: 200 },
    { url: 'http://127.0.0.1:5173/login', title: 'Sign in', status: 200 },
    { url: 'http://127.0.0.1:5173/products', title: 'Products', status: 200 },
    { url: 'http://127.0.0.1:5173/cart', title: 'Your cart', status: 200 },
  ],
};

const SAMPLE_PLAN: TestPlan = {
  tests: [
    {
      title: 'Home page loads',
      category: 'smoke',
      priority: 'p0',
      entryPath: '/',
      goal: 'The home page answers with its title and main navigation.',
      requiresAuth: false,
    },
    {
      title: 'Login form rejects an empty submit',
      category: 'form',
      priority: 'p1',
      entryPath: '/login',
      goal: 'Submitting the empty login form shows a validation message.',
      requiresAuth: false,
    },
    {
      title: 'Product list links to a product',
      category: 'navigation',
      priority: 'p1',
      entryPath: '/products',
      goal: 'Opening a product from the list shows its detail page.',
      requiresAuth: false,
    },
  ],
};

// ---------------------------------------------------------------- probing

interface SchemaCall<T> {
  readonly purpose: LlmPurpose;
  readonly schemaName: string;
  readonly schema: StructuredRequest<T>['schema'];
  readonly messages: readonly ChatMessage[];
  readonly maxOutputTokens: number;
}

async function probeSchema<T>(
  gate: ProviderGate,
  recorder: Recorder,
  model: string,
  call: SchemaCall<T>,
): Promise<SchemaResult> {
  // A fresh adapter and capability table per schema, so nothing learned from one call changes
  // the mode the next one starts in.
  const provider: AIProvider = gate.createProvider({
    capabilities: new CapabilityTable(),
    requestTimeoutMs: LIST_TIMEOUT_MS,
    idleTimeoutMs: REQUEST_TIMEOUT_MS,
  });
  recorder.exchanges = [];
  const startedAt = performance.now();
  let text = '';
  let usage: TokenUsage | null = null;
  let error: string | null = null;
  try {
    const stream = provider.streamStructured({
      purpose: call.purpose,
      model,
      messages: call.messages,
      schemaName: call.schemaName,
      schema: call.schema,
      maxOutputTokens: call.maxOutputTokens,
      temperature: 0,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      deadlineMs: REQUEST_TIMEOUT_MS,
      idleTimeoutMs: REQUEST_TIMEOUT_MS,
    });
    try {
      for await (const chunk of stream.chunks) text += chunk.text;
      usage = (await stream.done).usage;
    } finally {
      stream.done.catch(() => undefined);
    }
  } catch (caught) {
    error = shortError(caught);
  }
  const latencyMs = Math.round(performance.now() - startedAt);
  let outputValidates = false;
  if (error === null) {
    try {
      outputValidates = call.schema.safeParse(JSON.parse(text)).success;
    } catch {
      outputValidates = false;
    }
  }
  return {
    schemaName: call.schemaName,
    jsonSchemaAccepted: schemaAccepted(recorder.exchanges),
    requests: recorder.exchanges.map(
      (e) => `${e.format}${e.status === null ? '' : ` ${String(e.status)}`}`,
    ),
    outputValidates,
    usageReportedInStream: usage === null ? null : usage.outputTokens !== null,
    usage,
    outputChars: text.length,
    latencyMs,
    error,
  };
}

function allOf(values: readonly (boolean | null)[]): boolean | null {
  if (values.includes(false)) return false;
  if (values.length > 0 && values.every((v) => v === true)) return true;
  return null;
}

/** Picks the model: the env override, else the first listed local model, else the first listed. */
async function chooseModel(
  provider: AIProvider,
  override: string | undefined,
): Promise<string | null> {
  const models = await provider.listModels(AbortSignal.timeout(LIST_TIMEOUT_MS));
  if (override !== undefined && override.trim() !== '') return override.trim();
  return (models.find((m) => !m.cloudBacked) ?? models[0])?.id ?? null;
}

export async function probeServer(
  server: ServerDefinition,
  env: NodeJS.ProcessEnv,
): Promise<ProbeRow> {
  const raw = env[server.urlEnv];
  if (raw === undefined || raw.trim() === '')
    return { server: server.name, status: 'not configured' };

  const errors: string[] = [];
  let baseUrl = raw.trim();
  let model: string | null = null;
  let versions: Versions | null = null;
  let plan: SchemaResult | null = null;
  let generate: SchemaResult | null = null;
  try {
    baseUrl = baseUrlOf(raw, server.adapter);
    const profile: ProviderProfile = {
      id: `probe-${server.name}`,
      label: `Probe ${server.name}`,
      kind: 'custom',
      adapter: server.adapter,
      baseUrl,
      builtIn: false,
      apiKeyRef: null,
      apiKeyEnv: null,
    };
    const recorder = new Recorder();
    const classified = classifyEndpoint(profile);
    if (!classified.ok) throw new Error(classified.message);
    const { endpoint } = classified;
    const gate = ProviderGate.create({
      profile,
      // Running the probe against an explicit URL is the consent for that origin, and only it.
      consents: { isConsented: (candidate) => candidate === endpoint.origin },
      transport: recorder.wrap(createProviderHttpClient(endpoint)),
      redactor,
    });
    model = await chooseModel(
      gate.createProvider({ requestTimeoutMs: LIST_TIMEOUT_MS }),
      env[server.modelEnv],
    );
    versions = await serverVersions(server.name, gate, model);
    if (model === null) {
      errors.push('the server lists no model');
    } else {
      const planner = new Planner();
      const generator = new SpecGenerator();
      plan = await probeSchema(gate, recorder, model, {
        purpose: 'plan',
        schemaName: 'verdict_plan',
        schema: TestPlanSchema,
        messages: planner.messages(SAMPLE_CONTEXT, redactor),
        maxOutputTokens: PLAN_MAX_OUTPUT_TOKENS,
      });
      generate = await probeSchema(gate, recorder, model, {
        purpose: 'generate',
        schemaName: 'verdict_generate',
        schema: SpecBatchSchema,
        messages: generator.messages({ context: SAMPLE_CONTEXT, plan: SAMPLE_PLAN }, redactor, []),
        maxOutputTokens: generateMaxOutputTokens(SAMPLE_CONTEXT.maxTests),
      });
      for (const result of [plan, generate]) {
        if (result.error !== null) errors.push(`${result.schemaName}: ${result.error}`);
      }
    }
  } catch (caught) {
    errors.push(shortError(caught));
  }
  const schemaResults = [plan, generate].filter((r): r is SchemaResult => r !== null);
  const outputValidates = {
    plan: plan === null ? null : plan.outputValidates,
    generate: generate === null ? null : generate.outputValidates,
  };
  const ok =
    errors.length === 0 && outputValidates.plan === true && outputValidates.generate === true;
  return {
    server: server.name,
    status: ok ? 'ok' : 'failed',
    adapter: server.adapter,
    baseUrl,
    model,
    versions,
    jsonSchemaAccepted: allOf(schemaResults.map((r) => r.jsonSchemaAccepted)),
    outputValidates,
    usageReportedInStream: allOf(schemaResults.map((r) => r.usageReportedInStream)),
    schemas: { plan, generate },
    errors,
  };
}
