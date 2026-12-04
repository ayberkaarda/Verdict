// Shared HTTP plumbing for the provider adapters. Every request goes through the injected
// `SafeHttpClient` as a streamed exchange: it has its own total deadline and idle timeout instead
// of the client's 10 s default, and redirects are never followed, so neither a prompt nor a key
// can be redirected elsewhere. The API key is fetched from the injected getter for each request,
// only for the profile's own origin, and lives only in that request's headers.
import { normaliseOrigin } from '../../network/origin-set.js';
import type {
  SafeHttpClient,
  SafeHttpMethod,
  SafeHttpStreamResponse,
} from '../../network/safe-http-client.js';
import type { CapabilityProfileRef, CapabilityTable } from '../capabilities.js';
import type { ProviderAdapter } from '../provider.js';
import { ProviderError, toProviderError } from './errors.js';
import { asRecord } from './wire.js';

/** The part of `SafeHttpClient` the adapters use. */
export type ProviderHttpClient = Pick<SafeHttpClient, 'stream'>;

/**
 * Returns the key bound to `origin`, or `null` when no key is bound to exactly that origin. The
 * adapter passes its own canonical origin; a binding for another origin must yield `null`.
 */
export type ApiKeyGetter = (origin: string) => Promise<string | null> | string | null;

/** Optional request fields a server may reject; the adapter then retries once without them. */
export type RejectableField =
  'json_schema' | 'stream_options' | 'temperature' | 'tool_choice' | 'output_config';

export interface FallbackRetryInfo {
  readonly adapter: ProviderAdapter;
  readonly profileId: string;
  readonly model: string;
  readonly field: RejectableField;
}

/** Options every adapter takes. */
export interface ProviderOptions {
  readonly http: ProviderHttpClient;
  readonly baseUrl: string;
  /** Capability-table key: the profile id and the kind of server behind it. */
  readonly profile: CapabilityProfileRef;
  readonly getApiKey?: ApiKeyGetter;
  /** Shared table; a private one is created when omitted. */
  readonly capabilities?: CapabilityTable;
  /**
   * Called before the debited fallback retry (SPEC §3.5). The caller debits `LlmCallBudget` here
   * and returns `false` when it cannot, in which case no retry is sent.
   */
  readonly beforeFallbackRetry?: (info: FallbackRetryInfo) => boolean | Promise<boolean>;
  /** Total deadline for model listing and warm-up requests. Default 10 s. */
  readonly requestTimeoutMs?: number;
  /** Idle timeout for model listing and warm-up requests. Default 30 s (covers model loading). */
  readonly idleTimeoutMs?: number;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

export interface ProviderCall {
  /** Path appended to the base URL, query string included. */
  readonly path: string;
  readonly method: SafeHttpMethod;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly idleTimeoutMs: number;
}

export type ProviderResponse =
  | { readonly ok: true; readonly response: SafeHttpStreamResponse }
  | { readonly ok: false; readonly status: number; readonly text: string };

/** Builds a header set from the key; the key appears in nothing else. */
export type AuthHeaders = (key: string) => Readonly<Record<string, string>>;

export class ProviderTransport {
  readonly origin: string;
  readonly #base: string;
  readonly #http: ProviderHttpClient;
  readonly #getApiKey: ApiKeyGetter | undefined;
  readonly #authHeaders: AuthHeaders;

  constructor(
    http: ProviderHttpClient,
    baseUrl: string,
    getApiKey: ApiKeyGetter | undefined,
    authHeaders: AuthHeaders,
  ) {
    this.origin = normaliseOrigin(baseUrl);
    this.#base = baseUrl.replace(/\/+$/, '');
    this.#http = http;
    this.#getApiKey = getApiKey;
    this.#authHeaders = authHeaders;
  }

  url(path: string): string {
    return `${this.#base}${path}`;
  }

  /** Sends one request. A non-2xx answer is returned with its (capped) body text. */
  async send(call: ProviderCall): Promise<ProviderResponse> {
    const url = this.url(call.path);
    const headers: Record<string, string> = { accept: 'application/json', ...call.headers };
    if (call.body !== undefined) headers['content-type'] = 'application/json';
    // Attach the key only to a request whose origin is the profile's own origin.
    if (this.#getApiKey !== undefined && normaliseOrigin(url) === this.origin) {
      const key = await this.#getApiKey(this.origin);
      if (key !== null && key !== '') Object.assign(headers, this.#authHeaders(key));
    }
    let response: SafeHttpStreamResponse;
    try {
      response = await this.#http.stream({
        url,
        method: call.method,
        headers,
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
        signal: call.signal,
        deadlineMs: call.deadlineMs,
        idleTimeoutMs: call.idleTimeoutMs,
      });
    } catch (error) {
      throw toProviderError(error);
    }
    if (response.status >= 300 && response.status < 400) {
      response.cancel();
      throw new ProviderError(
        'redirect_refused',
        `The provider answered with a redirect (${String(response.status)}); provider requests do not follow redirects`,
        response.status,
      );
    }
    if (response.status < 200 || response.status >= 300) {
      try {
        const text = await response.text(MAX_ERROR_BODY_BYTES);
        return { ok: false, status: response.status, text };
      } catch (error) {
        throw toProviderError(error);
      }
    }
    return { ok: true, response };
  }

  /** Sends a request whose success body is one JSON document. */
  async json(call: ProviderCall): Promise<unknown> {
    const result = await this.send(call);
    if (!result.ok) throw httpStatusError(result.status, result.text);
    let text: string;
    try {
      text = await result.response.text();
    } catch (error) {
      throw toProviderError(error);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new ProviderError('protocol', 'The provider returned invalid JSON', null, {
        cause: error,
      });
    }
  }
}

/** The human-readable message of a provider error body, if it has one. */
export function errorMessageOf(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text.trim().slice(0, 500);
  }
  const root = asRecord(parsed);
  const error = asRecord(root?.['error']);
  const candidates = [error?.['message'], root?.['error'], root?.['message'], root?.['detail']];
  const found = candidates.find((value): value is string => typeof value === 'string');
  return (found ?? text).trim().slice(0, 500);
}

export function httpStatusError(status: number, text: string): ProviderError {
  const detail = errorMessageOf(text);
  return new ProviderError(
    'http_status',
    `The provider answered ${String(status)}${detail === '' ? '' : `: ${detail}`}`,
    status,
  );
}

/**
 * Decides which optional field a 400/422 answer rejected, from the error's `param` and message.
 * Only fields in `candidates` are considered, in order.
 */
export function rejectedField(
  status: number,
  text: string,
  candidates: readonly (readonly [RejectableField, readonly string[]])[],
): RejectableField | null {
  if (status !== 400 && status !== 422) return null;
  let param = '';
  try {
    const error = asRecord(asRecord(JSON.parse(text))?.['error']);
    const value = error?.['param'];
    if (typeof value === 'string') param = value.toLowerCase();
  } catch {
    // Not JSON: fall back to the message text.
  }
  const message = errorMessageOf(text).toLowerCase();
  for (const [field, needles] of candidates) {
    if (needles.some((needle) => param.includes(needle))) return field;
  }
  for (const [field, needles] of candidates) {
    if (needles.some((needle) => message.includes(needle))) return field;
  }
  return null;
}

export interface FallbackStep<M> {
  readonly field: RejectableField;
  readonly mode: M;
}

export interface SendWithFallbackArgs<M> {
  readonly transport: ProviderTransport;
  readonly info: Omit<FallbackRetryInfo, 'field'>;
  readonly beforeFallbackRetry:
    ((info: FallbackRetryInfo) => boolean | Promise<boolean>) | undefined;
  readonly mode: M;
  readonly build: (mode: M) => ProviderCall;
  /** The field a failed answer rejected and the mode to retry in, or `null` when it is fatal. */
  readonly fallback: (status: number, text: string, mode: M) => FallbackStep<M> | null;
  /** Records the rejection in the capability table. */
  readonly learn: (field: RejectableField) => void;
}

/**
 * Sends a request and, when the server rejects an optional field, retries once without it
 * (SPEC §3.5). Each distinct field gets at most one retry, and every retry is announced to
 * `beforeFallbackRetry` first so the caller can debit it. Streaming itself is never dropped.
 */
export async function sendWithFallback<M>(
  args: SendWithFallbackArgs<M>,
): Promise<{ readonly response: SafeHttpStreamResponse; readonly mode: M }> {
  let mode = args.mode;
  const tried = new Set<RejectableField>();
  for (;;) {
    const result = await args.transport.send(args.build(mode));
    if (result.ok) return { response: result.response, mode };
    const step = args.fallback(result.status, result.text, mode);
    if (step === null || tried.has(step.field)) {
      throw httpStatusError(result.status, result.text);
    }
    tried.add(step.field);
    args.learn(step.field);
    const info: FallbackRetryInfo = { ...args.info, field: step.field };
    const allowed =
      args.beforeFallbackRetry === undefined || (await args.beforeFallbackRetry(info));
    if (!allowed) {
      throw new ProviderError(
        'rejected_field',
        `The provider rejected ${step.field} and the fallback retry was not allowed`,
        result.status,
      );
    }
    mode = step.mode;
  }
}

/** Output shorter than this says nothing about whether a server streams incrementally. */
export const INCREMENTAL_EVIDENCE_CHARS = 512;

/** Counts emitted deltas so an adapter can learn whether output arrived incrementally. */
export class DeltaCounter {
  count = 0;
  length = 0;

  add(text: string): void {
    if (text === '') return;
    this.count += 1;
    this.length += text.length;
  }

  /** `true`/`false` once there is enough output to tell, otherwise `null`. */
  incremental(): boolean | null {
    if (this.count >= 2) return true;
    return this.length >= INCREMENTAL_EVIDENCE_CHARS ? false : null;
  }
}
