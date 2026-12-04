// ProviderGate (SPEC §3.5, §4.8, §11.2): the only way provider adapters reach the network. Every
// request is checked against the profile's canonical origin and the stored cloud consents before
// it is sent, the API key is attached only to the origin it is bound to, and every inference
// request is debited from the run's LlmCallBudget first. Adapters are built with `gate.http` as
// their HTTP client (plus `gate.getApiKey` and `gate.canRetry`); callers use `gate.wrap(provider)`.
import {
  SafeHttpClient,
  type SafeHttpClientOptions,
  type SafeHttpRequest,
  type SafeHttpResponse,
  type SafeHttpStreamRequest,
  type SafeHttpStreamResponse,
} from '../../network/safe-http-client.js';
import { destinationOrigin, OriginSet } from '../../network/origin-set.js';
import type { LlmCallBudget } from '../budget.js';
import type { CloudConsentCheck } from '../consent.js';
import type { AIProvider, LlmPurpose, ModelInfo, ProviderAdapter } from '../provider.js';
import type { ResolvedApiKey } from './keys.js';
import {
  classifyEndpoint,
  type ModelDestination,
  modelDestination,
  type ProviderEndpoint,
} from './locality.js';
import type { ProviderProfile } from './types.js';

/** The HTTP surface the gate guards and hands to adapters; `SafeHttpClient` satisfies it. */
export interface GateHttpClient {
  request(req: SafeHttpRequest): Promise<SafeHttpResponse>;
  stream(req: SafeHttpStreamRequest): Promise<SafeHttpStreamResponse>;
}

/** The request fields the gate inspects; both request shapes have them. */
export type GateRequest = Pick<SafeHttpRequest, 'url' | 'method' | 'headers' | 'body'>;

export type ProviderRefusalCode =
  'endpoint_refused' | 'consent_required' | 'origin_mismatch' | 'adapter_mismatch';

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
}

export type ConnectionTestResult =
  | { readonly ok: true; readonly models: readonly ModelInfo[] }
  | { readonly ok: false; readonly code: string; readonly message: string };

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
  readonly #cloudModels = new Set<string>();
  #purpose: LlmPurpose | null = null;

  private constructor(options: ProviderGateOptions, endpoint: ProviderEndpoint) {
    this.profile = options.profile;
    this.endpoint = endpoint;
    this.#consents = options.consents;
    this.#transport = options.transport;
    this.#apiKey = options.apiKey ?? null;
    this.#budget = options.budget ?? null;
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

  /** Locality, required consents and badge for a request using `model` (or none, e.g. listing). */
  destination(model: string | ModelInfo | null): ModelDestination {
    return modelDestination(this.endpoint, this.profile.adapter, model, this.#cloudModels);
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
   * Checks one request and returns it ready to send: same origin as the profile, consents in
   * place (including the Ollama cloud consent when the body names a cloud-backed model), caller
   * credentials stripped, the bound key attached, and inference debited from the budget last so
   * a refused request costs nothing.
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
    this.assertAllowed(model);

    let headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) headers[name] = value;
    }
    const key = this.#apiKey;
    if (key !== null && key.origin === this.endpoint.origin && target === key.origin) {
      headers = attachKey(this.profile.adapter, headers, key.key);
    }
    if (
      this.#budget !== null &&
      isInferenceRequest(this.profile.adapter, req.method ?? 'GET', url, body)
    ) {
      this.#budget.debit(this.#purpose);
    }
    return { ...req, headers };
  }

  /** The provider with consent checked before every call and cloud-backed models remembered. */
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
    const wrapped: AIProvider = {
      adapter: provider.adapter,
      origin: provider.origin,
      listModels: async (signal) => {
        this.assertAllowed(null);
        const models = await provider.listModels(signal);
        for (const model of models) if (model.cloudBacked) this.#cloudModels.add(model.id);
        return models;
      },
      streamStructured: (request) => {
        this.assertAllowed(request.model);
        this.#purpose = request.purpose;
        return provider.streamStructured(request);
      },
    };
    const warmUp = provider.warmUp?.bind(provider);
    if (warmUp === undefined) return wrapped;
    return {
      ...wrapped,
      warmUp: async (model, signal) => {
        this.assertAllowed(model);
        await warmUp(model, signal);
      },
    };
  }

  /** `[Test connection]`: lists models through the gate, so it is refused before consent. */
  async testConnection(provider: AIProvider, signal: AbortSignal): Promise<ConnectionTestResult> {
    try {
      const models = await this.wrap(provider).listModels(signal);
      return { ok: true, models };
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : 'error';
      const message = error instanceof Error ? error.message : 'Connection failed';
      return { ok: false, code, message };
    }
  }
}
