// ProviderGate (SPEC §3.5, §4.8, §11.2): the only way provider adapters reach the network. Every
// request is checked against the profile's canonical origin and the stored cloud consents before
// it is sent, the API key is attached only to the origin it is bound to, and every inference
// request is debited from the run's LlmCallBudget first, under the purpose of the call that sent
// it. Prompt text is redacted once more on its way out. `gate.createProvider()` builds the
// profile's adapter on the gate's guarded client; `gate.wrap(provider)` accepts only an adapter
// that was built on `gate.http`, so no request can bypass `authorize()`. An Ollama model is sent
// nothing (inference, warm-up, calibration) until the server's own model list has said whether it
// runs locally or on Ollama's cloud.
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  SafeHttpClient,
  SafeHttpError,
  type SafeHttpClientOptions,
  type SafeHttpRequest,
  type SafeHttpResponse,
  type SafeHttpStreamRequest,
  type SafeHttpStreamResponse,
} from '../../network/safe-http-client.js';
import { destinationOrigin, OriginSet } from '../../network/origin-set.js';
import { createRedactor, type Redactor } from '../../security/redactor.js';
import type { LlmCallBudget } from '../budget.js';
import type { CapabilityTable } from '../capabilities.js';
import type { CloudConsentCheck } from '../consent.js';
import type {
  AIProvider,
  LlmPurpose,
  ModelInfo,
  ProviderAdapter,
  StructuredStream,
} from '../provider.js';
import { AnthropicProvider } from '../providers/anthropic.js';
import { ProviderError } from '../providers/errors.js';
import { providerHttpOf, registerProviderHttp, type ProviderOptions } from '../providers/http.js';
import { OllamaProvider } from '../providers/ollama.js';
import { OpenAICompatibleProvider } from '../providers/openai-compatible.js';
import type { ResolvedApiKey } from './keys.js';
import {
  classifyEndpoint,
  isCloudModelName,
  type ModelDestination,
  modelDestination,
  type ProviderEndpoint,
} from './locality.js';
import { MemoryModelClassStore, type ModelClassStore } from './model-classes.js';
import type { ProviderProfile } from './types.js';

/** The HTTP surface the gate guards and hands to adapters; `SafeHttpClient` satisfies it. */
export interface GateHttpClient {
  request(req: SafeHttpRequest): Promise<SafeHttpResponse>;
  stream(req: SafeHttpStreamRequest): Promise<SafeHttpStreamResponse>;
}

/** The request fields the gate inspects; both request shapes have them. */
export type GateRequest = Pick<SafeHttpRequest, 'url' | 'method' | 'headers' | 'body'>;

export type ProviderRefusalCode =
  | 'endpoint_refused'
  | 'consent_required'
  | 'origin_mismatch'
  | 'adapter_mismatch'
  /** An Ollama model whose destination (local or cloud) the server's model list has not shown. */
  | 'model_unclassified';

export class ProviderRefusedError extends Error {
  override readonly name = 'ProviderRefusedError';
  readonly code: ProviderRefusalCode;
  /** The origin the refusal is about (the one needing consent, or the mismatching one). */
  readonly origin: string | null;

  constructor(code: ProviderRefusalCode, message: string, origin: string | null = null) {
    super(message);
    this.code = code;
    this.origin = origin;
  }
}

export interface ProviderGateOptions {
  readonly profile: ProviderProfile;
  readonly consents: CloudConsentCheck;
  /** Usually {@link createProviderHttpClient} for the profile's endpoint. */
  readonly transport: GateHttpClient;
  readonly apiKey?: ResolvedApiKey | null;
  /** The run's counter; without one (Settings: connection test) inference is not counted. */
  readonly budget?: LlmCallBudget | null;
  /**
   * The run's redactor, applied to every outgoing prompt text (a function is called per request,
   * so keys loaded later are included). The bound API key is always masked as well.
   */
  readonly redactor?: Redactor | (() => Redactor);
  /** Where Ollama models run; persist it with {@link SettingsModelClassStore}. Default: memory. */
  readonly modelClasses?: ModelClassStore;
}

/** Adapter settings for {@link ProviderGate.createProvider}; transport, key and retry hook are the gate's. */
export interface GateProviderOptions {
  readonly capabilities?: CapabilityTable;
  readonly requestTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly monotonic?: () => number;
  /** Ollama only. */
  readonly keepAlive?: string | number;
  /** Ollama only. */
  readonly warmUpDeadlineMs?: number;
  /** Anthropic only. */
  readonly defaultMaxOutputTokens?: number;
}

export type ConnectionTestResult =
  | { readonly ok: true; readonly models: readonly ModelInfo[] }
  | {
      readonly ok: false;
      readonly code: string;
      /** A fixed local message; provider-controlled text never appears here. */
      readonly message: string;
      /** The HTTP status the provider answered with, when it answered. */
      readonly status?: number | null;
    };

/** The purpose of the structured call a request belongs to, carried across its retries. */
const purposeScope = new AsyncLocalStorage<LlmPurpose>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Prompt text in a request body, redacted; `null` when nothing changed. */
function redactPrompt(
  body: Record<string, unknown>,
  redact: (text: string) => string,
): Record<string, unknown> | null {
  const state = { changed: false };
  const text = (value: unknown, system = false): unknown => {
    if (typeof value === 'string') {
      const masked = redact(value);
      if (system && masked !== value) throw new Error('System prompt changed during redaction');
      if (masked !== value) state.changed = true;
      return masked;
    }
    if (Array.isArray(value)) {
      return value.map((part: unknown) =>
        isRecord(part) && typeof part['text'] === 'string'
          ? { ...part, text: text(part['text'], system) }
          : part,
      );
    }
    return value;
  };
  const out: Record<string, unknown> = { ...body };
  const messages = body['messages'];
  if (Array.isArray(messages)) {
    out['messages'] = messages.map((message: unknown) =>
      isRecord(message)
        ? { ...message, content: text(message['content'], message['role'] === 'system') }
        : message,
    );
  }
  if ('system' in body) out['system'] = text(body['system'], true);
  if ('prompt' in body) out['prompt'] = text(body['prompt']);
  return state.changed ? out : null;
}

/** A stream whose request is sent only after `open` resolved (an Ollama model being classified). */
function deferredStream(open: () => Promise<StructuredStream>): StructuredStream {
  const opened = open();
  opened.catch(() => undefined);
  const done = opened.then((stream) => stream.done);
  done.catch(() => undefined);
  async function* chunks(): AsyncGenerator<{ readonly text: string }> {
    const stream = await opened;
    yield* stream.chunks;
  }
  return { chunks: chunks(), done };
}

/** Headers that carry credentials; callers cannot set them, only the gate attaches the key. */
const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'cookie',
]);

function bodyJson(body: GateRequest['body']): Record<string, unknown> | null {
  if (body === undefined) return null;
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * True for requests that ask for a completion. Ollama's `/api/chat` and `/api/generate` count only
 * when they carry messages or a prompt: a bare `keep_alive` load produces no completion.
 */
export function isInferenceRequest(
  adapter: ProviderAdapter,
  method: string,
  url: URL,
  body: Record<string, unknown> | null,
): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  const path = url.pathname.replace(/\/+$/, '');
  switch (adapter) {
    case 'openai-compatible':
      return path.endsWith('/chat/completions') || path.endsWith('/completions');
    case 'anthropic':
      return path.endsWith('/v1/messages');
    case 'ollama': {
      if (!path.endsWith('/api/chat') && !path.endsWith('/api/generate')) return false;
      const messages = body?.['messages'];
      const prompt = body?.['prompt'];
      return (
        (Array.isArray(messages) && messages.length > 0) ||
        (typeof prompt === 'string' && prompt.length > 0)
      );
    }
  }
}

function attachKey(
  adapter: ProviderAdapter,
  headers: Record<string, string>,
  key: string,
): Record<string, string> {
  if (adapter === 'anthropic') return { ...headers, 'x-api-key': key };
  return { ...headers, authorization: `Bearer ${key}` };
}

/** A SafeHttpClient that may reach only the endpoint's origin; loopback endpoints stay loopback. */
export function createProviderHttpClient(
  endpoint: ProviderEndpoint,
  options: Omit<SafeHttpClientOptions, 'allowedOrigins' | 'loopbackOnly'> = {},
): SafeHttpClient {
  return new SafeHttpClient({
    ...options,
    allowedOrigins: new OriginSet([endpoint.origin]),
    loopbackOnly: endpoint.loopback,
  });
}

export class ProviderGate {
  readonly profile: ProviderProfile;
  readonly endpoint: ProviderEndpoint;
  /** The guarded HTTP client to hand to the adapter. */
  readonly http: GateHttpClient;
  readonly #consents: CloudConsentCheck;
  readonly #transport: GateHttpClient;
  readonly #apiKey: ResolvedApiKey | null;
  readonly #budget: LlmCallBudget | null;
  readonly #redactor: ProviderGateOptions['redactor'];
  readonly #keyRedactor: Redactor;
  readonly #classes: ModelClassStore;

  private constructor(options: ProviderGateOptions, endpoint: ProviderEndpoint) {
    this.profile = options.profile;
    this.endpoint = endpoint;
    this.#consents = options.consents;
    this.#transport = options.transport;
    this.#apiKey = options.apiKey ?? null;
    this.#budget = options.budget ?? null;
    this.#redactor = options.redactor;
    this.#keyRedactor = createRedactor({
      dynamicSecrets: this.#apiKey === null ? [] : [this.#apiKey.key],
    });
    this.#classes = options.modelClasses ?? new MemoryModelClassStore();
    // Async so that a refusal surfaces as a rejected promise, like a network failure.
    this.http = {
      request: async (req) => {
        const authorized = this.authorize(req);
        return await this.#transport.request(authorized);
      },
      stream: async (req) => {
        const authorized = this.authorize(req);
        return await this.#transport.stream(authorized);
      },
    };
  }

  /**
   * For an adapter's key getter: the bound key for exactly the profile origin, else `null`. The
   * gate strips adapter-set credentials and attaches the same key itself, so this only keeps the
   * adapter's own header logic consistent.
   */
  readonly getApiKey = (origin: string): string | null => {
    const key = this.#apiKey;
    return key !== null && key.origin === this.endpoint.origin && origin === key.origin
      ? key.key
      : null;
  };

  /**
   * For an adapter's `beforeFallbackRetry` hook: whether one more inference request can be sent.
   * It does not debit; the gate debits the retry itself when the adapter sends it.
   */
  readonly canRetry = (): boolean => this.#budget === null || this.#budget.remaining > 0;

  /** Classifies the profile's endpoint; a refused endpoint (plain http off-machine) throws. */
  static create(options: ProviderGateOptions): ProviderGate {
    const result = classifyEndpoint(options.profile);
    if (!result.ok) throw new ProviderRefusedError('endpoint_refused', result.message);
    return new ProviderGate(options, result.endpoint);
  }

  /**
   * Whether `model` runs on Ollama's cloud: `true`/`false` once known from its name or the
   * server's model list, `null` while unclassified. Always `false` for other adapters.
   */
  cloudBacked(model: string): boolean | null {
    if (this.profile.adapter !== 'ollama') return false;
    if (isCloudModelName(model)) return true;
    return this.#classes.get(this.profile.id, this.endpoint.origin, model);
  }

  /** Locality, required consents and badge for a request using `model` (or none, e.g. listing). */
  destination(model: string | ModelInfo | null): ModelDestination {
    const name = model === null ? null : typeof model === 'string' ? model : model.id;
    const known =
      name !== null && this.cloudBacked(name) === true ? new Set([name]) : new Set<string>();
    return modelDestination(this.endpoint, this.profile.adapter, model, known);
  }

  /** The origins that still need a consent before a request using `model` may be sent. */
  missingConsents(model: string | ModelInfo | null): readonly string[] {
    return this.destination(model).consentOrigins.filter(
      (origin) => !this.#consents.isConsented(origin),
    );
  }

  /** Throws {@link ProviderRefusedError} unless every needed consent is stored. */
  assertAllowed(model: string | ModelInfo | null): void {
    const missing = this.missingConsents(model)[0];
    if (missing !== undefined) {
      throw new ProviderRefusedError(
        'consent_required',
        `Cloud provider consent is required for ${missing}`,
        missing,
      );
    }
  }

  /**
   * Checks one request and returns it ready to send: same origin as the profile, an Ollama model
   * already classified, consents in place (including the Ollama cloud consent when the body names
   * a cloud-backed model), prompt text redacted, caller credentials stripped, the bound key
   * attached, and inference debited from the budget last so a refused request costs nothing.
   */
  authorize<R extends GateRequest>(req: R): R {
    const target = destinationOrigin(req.url);
    if (target !== this.endpoint.origin) {
      throw new ProviderRefusedError(
        'origin_mismatch',
        'Provider requests may only go to the profile origin',
        target,
      );
    }
    const url = new URL(req.url);
    const body = bodyJson(req.body);
    const model = typeof body?.['model'] === 'string' ? body['model'] : null;
    if (model !== null && this.cloudBacked(model) === null) throw this.#unclassified(model);
    this.assertAllowed(model);

    let headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) headers[name] = value;
    }
    const key = this.#apiKey;
    if (key !== null && key.origin === this.endpoint.origin && target === key.origin) {
      headers = attachKey(this.profile.adapter, headers, key.key);
    }
    const redacted = body === null ? null : redactPrompt(body, this.#redact);
    if (
      this.#budget !== null &&
      isInferenceRequest(this.profile.adapter, req.method ?? 'GET', url, body)
    ) {
      this.#budget.debit(purposeScope.getStore() ?? null);
    }
    return {
      ...req,
      headers,
      ...(redacted === null ? {} : { body: JSON.stringify(redacted) }),
    };
  }

  readonly #redact = (text: string): string => {
    const configured = this.#redactor;
    const run = typeof configured === 'function' ? configured() : configured;
    return this.#keyRedactor.redact(run === undefined ? text : run.redact(text));
  };

  #unclassified(model: string): ProviderRefusedError {
    return new ProviderRefusedError(
      'model_unclassified',
      `The Ollama server has not listed the model ${model}, so where it runs is unknown`,
    );
  }

  /** Records where each listed Ollama model runs. */
  #remember(models: readonly ModelInfo[]): void {
    if (this.profile.adapter !== 'ollama') return;
    for (const model of models) {
      const cloud = model.cloudBacked || isCloudModelName(model.id);
      this.#classes.set(this.profile.id, this.endpoint.origin, model.id, cloud);
    }
  }

  /** Lists the models (a local-only call for a loopback Ollama) until `model` is classified. */
  async #classify(provider: AIProvider, model: string, signal: AbortSignal): Promise<void> {
    if (this.cloudBacked(model) !== null) return;
    this.assertAllowed(null);
    this.#remember(await provider.listModels(signal));
    if (this.cloudBacked(model) === null) throw this.#unclassified(model);
  }

  /**
   * The profile's adapter, built on the gate's guarded client with the gate's key getter and
   * retry hook, and wrapped. Prefer this to constructing an adapter and calling {@link wrap}.
   */
  createProvider(options: GateProviderOptions = {}): AIProvider {
    const base: ProviderOptions = {
      http: this.http,
      baseUrl: this.profile.baseUrl,
      profile: { id: this.profile.id, kind: this.profile.kind },
      getApiKey: this.getApiKey,
      beforeFallbackRetry: this.canRetry,
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
      ...(options.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: options.requestTimeoutMs }),
      ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
      ...(options.monotonic === undefined ? {} : { monotonic: options.monotonic }),
    };
    switch (this.profile.adapter) {
      case 'ollama':
        return this.wrap(
          new OllamaProvider({
            ...base,
            isCloudBacked: (model) => this.cloudBacked(model) === true,
            ...(options.keepAlive === undefined ? {} : { keepAlive: options.keepAlive }),
            ...(options.warmUpDeadlineMs === undefined
              ? {}
              : { warmUpDeadlineMs: options.warmUpDeadlineMs }),
          }),
        );
      case 'openai-compatible':
        return this.wrap(new OpenAICompatibleProvider(base));
      case 'anthropic':
        return this.wrap(
          new AnthropicProvider({
            ...base,
            ...(options.defaultMaxOutputTokens === undefined
              ? {}
              : { defaultMaxOutputTokens: options.defaultMaxOutputTokens }),
          }),
        );
    }
  }

  /**
   * The provider with consent checked before every call, Ollama models classified before first
   * use, and each call's purpose carried to the requests it sends. Only an adapter built on
   * {@link http} is accepted, so every request it makes, retries included, passes
   * {@link authorize}.
   */
  wrap(provider: AIProvider): AIProvider {
    if (provider.adapter !== this.profile.adapter) {
      throw new ProviderRefusedError('adapter_mismatch', 'Adapter does not match the profile');
    }
    if (destinationOrigin(provider.origin) !== this.endpoint.origin) {
      throw new ProviderRefusedError(
        'origin_mismatch',
        'Adapter origin does not match the profile origin',
        destinationOrigin(provider.origin),
      );
    }
    if (providerHttpOf(provider) !== this.http) {
      throw new ProviderRefusedError(
        'adapter_mismatch',
        'The adapter does not send its requests through this gate',
      );
    }
    const wrapped: AIProvider = {
      adapter: provider.adapter,
      origin: provider.origin,
      listModels: async (signal) => {
        this.assertAllowed(null);
        const models = await provider.listModels(signal);
        this.#remember(models);
        return models;
      },
      streamStructured: (request) => {
        const send = (): StructuredStream =>
          purposeScope.run(request.purpose, () => provider.streamStructured(request));
        if (this.cloudBacked(request.model) !== null) {
          this.assertAllowed(request.model);
          return send();
        }
        return deferredStream(async () => {
          await this.#classify(provider, request.model, request.signal);
          this.assertAllowed(request.model);
          return send();
        });
      },
    };
    const warmUp = provider.warmUp?.bind(provider);
    const result: AIProvider =
      warmUp === undefined
        ? wrapped
        : {
            ...wrapped,
            warmUp: async (model, signal) => {
              await this.#classify(provider, model, signal);
              this.assertAllowed(model);
              await warmUp(model, signal);
            },
          };
    // The wrapper sends only through this gate, so it may be wrapped (or tested) again.
    registerProviderHttp(result, this.http);
    return result;
  }

  /**
   * `[Test connection]`: lists models through the gate, so it is refused before consent. The
   * result carries only local messages and the status code, never text the provider sent.
   */
  async testConnection(provider: AIProvider, signal: AbortSignal): Promise<ConnectionTestResult> {
    try {
      const models = await this.wrap(provider).listModels(signal);
      return { ok: true, models };
    } catch (error) {
      if (error instanceof ProviderRefusedError) {
        return { ok: false, code: error.code, message: error.message, status: null };
      }
      if (error instanceof ProviderError) {
        return { ok: false, code: error.code, message: error.message, status: error.status };
      }
      if (error instanceof SafeHttpError) {
        return { ok: false, code: error.code, message: error.message, status: null };
      }
      return { ok: false, code: 'error', message: 'Connection failed', status: null };
    }
  }
}
