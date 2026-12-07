import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { Agent, buildConnector, request as undiciRequest, type Dispatcher } from 'undici';
import type { OriginSet } from './origin-set.js';

// SafeHttpClient (SPEC §4.4): the only HTTP client in packages/core. For every hop, including
// each redirect (followed manually, at most 3):
// - the URL's origin must be in the caller's allowed set;
// - the host is resolved once and the connected address is checked: loopback-only callers, and
//   every `localhost` / `*.localhost` name, refuse a non-loopback address (this also defeats DNS
//   rebinding of `*.localhost`-style names);
// - a redirect is decided from its status and headers alone; its body is destroyed unread;
// - response size, decompressed size and total time are capped; bodies are streamed and aborted
//   at the cap.
// No cookie jar exists and caller `Cookie` headers are dropped, unless the client opts in with
// `allowCookieHeader` (the probe client only). A client may also restrict its methods
// (`allowedMethods`), and a request may ask for `redirect: 'manual'`: the first 3xx is returned
// as is and its `Location` is never contacted.

export const SAFE_HTTP_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const SAFE_HTTP_TIMEOUT_MS = 10_000;
export const SAFE_HTTP_MAX_REDIRECTS = 3;

export type SafeHttpErrorCode =
  | 'invalid_url'
  | 'origin_not_allowed'
  | 'address_not_allowed'
  | 'too_many_redirects'
  | 'response_too_large'
  | 'unsupported_encoding'
  | 'timeout'
  | 'aborted'
  | 'network'
  /** The method is not in the client's `allowedMethods`; nothing was sent. */
  | 'method_not_allowed';

export class SafeHttpError extends Error {
  override readonly name = 'SafeHttpError';
  constructor(
    readonly code: SafeHttpErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Resolves a host name to its addresses; injectable for tests. */
export type HostResolver = (hostname: string) => Promise<readonly LookupAddress[]>;

/** Opens the raw connection for one origin (undici's connector contract). */
export type SafeHttpConnector = buildConnector.connector;

/**
 * Builds the raw connector; injectable for tests. It receives the checked DNS lookup and the
 * connect timeout. The connected-peer check is applied to whatever socket it returns.
 */
export type SafeHttpConnectorFactory = (options: {
  readonly lookup: LookupFunction;
  readonly timeout: number;
}) => SafeHttpConnector;

export interface SafeHttpClientOptions {
  /** Every hop's origin must be in this set. */
  readonly allowedOrigins: OriginSet;
  /** Refuse any non-loopback connected address, whatever the host name. */
  readonly loopbackOnly?: boolean;
  readonly maxResponseBytes?: number;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly resolveHost?: HostResolver;
  /** Defaults to undici's `buildConnector`. */
  readonly createConnector?: SafeHttpConnectorFactory;
  /**
   * Keep a caller's `Cookie` header instead of dropping it (default false). Only the probe client
   * opts in, to replay a probe session's cookies to an in-scope origin; no cookie jar exists.
   */
  readonly allowCookieHeader?: boolean;
  /**
   * The methods this client may send; any other request fails with `method_not_allowed` before a
   * connection is opened. Absent: every {@link SafeHttpMethod}.
   */
  readonly allowedMethods?: readonly SafeHttpMethod[];
}

export type SafeHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface SafeHttpRequest {
  readonly url: string | URL;
  readonly method?: SafeHttpMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly maxResponseBytes?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * `follow` (default) follows up to `maxRedirects` checked hops. `manual` returns the first 3xx
   * as the response, with its headers (`location` included) and an empty body; the `Location`
   * target is never contacted.
   */
  readonly redirect?: 'follow' | 'manual';
  /**
   * Cut a body larger than `maxResponseBytes` at the cap instead of failing with
   * `response_too_large` (default false). The decompressed size is still capped.
   */
  readonly truncate?: boolean;
}

/**
 * A streamed exchange (LLM providers, SPEC §3.5). Instead of the client's total timeout it has its
 * own total deadline and an idle timeout that fires only when no byte arrives (the wait for the
 * response headers included), so a slow but healthy stream is never cut off. Redirects are never
 * followed: a 3xx answer is returned as is, with its body discarded.
 */
export interface SafeHttpStreamRequest {
  readonly url: string | URL;
  readonly method?: SafeHttpMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
  /** Total deadline for the whole exchange, body included. */
  readonly deadlineMs: number;
  /** Abort when no byte arrives for this long. */
  readonly idleTimeoutMs: number;
  readonly maxResponseBytes?: number;
}

export interface SafeHttpStreamResponse {
  readonly status: number;
  /** Lowercase header names; repeated headers joined with ", ". */
  readonly headers: Readonly<Record<string, string>>;
  readonly url: string;
  /** Body chunks in arrival order; iterate once. Failures are thrown as `SafeHttpError`. */
  readonly body: AsyncIterable<Buffer>;
  /** Reads the rest of the body (at most `limit` bytes) as UTF-8 text. */
  text(limit?: number): Promise<string>;
  /** Stops reading and releases the connection. */
  cancel(): void;
}

export interface SafeHttpResponse {
  readonly status: number;
  /** Lowercase header names; repeated headers joined with ", ". */
  readonly headers: Readonly<Record<string, string>>;
  /** Decompressed body. */
  readonly body: Buffer;
  /** The URL of the final hop. */
  readonly url: string;
  /** The URLs that answered with a redirect, in order. */
  readonly redirects: readonly string[];
  /** The body was cut at the cap (`truncate` requests only). */
  readonly truncated?: boolean;
  text(): string;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DROPPED_REQUEST_HEADERS = new Set(['cookie', 'cookie2', 'host', 'content-length']);
/** Dropped even when the client keeps the caller's `Cookie` header. */
const ALWAYS_DROPPED_REQUEST_HEADERS = new Set(['cookie2', 'host', 'content-length']);

/** `true` for 127.0.0.0/8, ::1 and IPv4-mapped loopback. */
export function isLoopbackAddress(address: string): boolean {
  const bare = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  const lower = bare.toLowerCase();
  if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
  const v4 = lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : lower;
  return isIP(v4) === 4 && v4.startsWith('127.');
}

/** `localhost` and `*.localhost` names must resolve to loopback (RFC 6761). */
function isLocalhostName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  return name === 'localhost' || name.endsWith('.localhost');
}

const defaultResolver: HostResolver = (hostname) =>
  dnsLookup(hostname, { all: true, order: 'verbatim' });

function flattenHeaders(headers: Dispatcher.ResponseData['headers']): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    result[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return result;
}

export class SafeHttpClient {
  readonly #allowed: OriginSet;
  readonly #loopbackOnly: boolean;
  readonly #maxResponseBytes: number;
  readonly #timeoutMs: number;
  readonly #maxRedirects: number;
  readonly #dropped: ReadonlySet<string>;
  readonly #allowedMethods: ReadonlySet<SafeHttpMethod> | null;
  readonly #agent: Agent;

  constructor(options: SafeHttpClientOptions) {
    this.#allowed = options.allowedOrigins;
    this.#loopbackOnly = options.loopbackOnly ?? false;
    this.#maxResponseBytes = options.maxResponseBytes ?? SAFE_HTTP_MAX_RESPONSE_BYTES;
    this.#timeoutMs = options.timeoutMs ?? SAFE_HTTP_TIMEOUT_MS;
    this.#maxRedirects = options.maxRedirects ?? SAFE_HTTP_MAX_REDIRECTS;
    this.#dropped =
      options.allowCookieHeader === true ? ALWAYS_DROPPED_REQUEST_HEADERS : DROPPED_REQUEST_HEADERS;
    this.#allowedMethods =
      options.allowedMethods === undefined ? null : new Set(options.allowedMethods);
    const resolveHost = options.resolveHost ?? defaultResolver;

    const mustBeLoopback = (hostname: string): boolean =>
      this.#loopbackOnly || isLocalhostName(hostname);

    // Resolve once; refuse before connecting if a restricted name has a non-loopback address.
    const lookup: LookupFunction = (hostname, lookupOptions: LookupOptions, callback) => {
      resolveHost(hostname).then(
        (addresses) => {
          const usable = addresses.filter(
            (a) =>
              lookupOptions.family === undefined ||
              lookupOptions.family === 0 ||
              a.family === lookupOptions.family,
          );
          if (usable.length === 0) {
            callback(
              Object.assign(new Error(`No address for ${hostname}`), { code: 'ENOTFOUND' }),
              '',
            );
            return;
          }
          if (mustBeLoopback(hostname) && usable.some((a) => !isLoopbackAddress(a.address))) {
            callback(
              new SafeHttpError('address_not_allowed', 'Host resolved to a non-loopback address'),
              '',
            );
            return;
          }
          if (lookupOptions.all === true) {
            callback(
              null,
              usable.map((a) => ({ address: a.address, family: a.family })),
            );
          } else {
            const first = usable[0];
            if (first === undefined) return;
            callback(null, first.address, first.family);
          }
        },
        (error: unknown) => {
          callback(error instanceof Error ? error : new Error(String(error)), '');
        },
      );
    };

    const createConnector: SafeHttpConnectorFactory =
      options.createConnector ??
      ((connectorOptions) =>
        buildConnector({ lookup: connectorOptions.lookup, timeout: connectorOptions.timeout }));
    const baseConnect = createConnector({ lookup, timeout: this.#timeoutMs });
    // Check the address the socket actually connected to.
    const connect: buildConnector.connector = (connectOptions, callback) => {
      baseConnect(connectOptions, (...args) => {
        const [error, socket] = args;
        if (error !== null) {
          callback(error, null);
          return;
        }
        const remote = socket.remoteAddress ?? '';
        if (mustBeLoopback(connectOptions.hostname) && !isLoopbackAddress(remote)) {
          socket.destroy();
          callback(
            new SafeHttpError('address_not_allowed', 'Connected to a non-loopback address'),
            null,
          );
          return;
        }
        callback(null, socket);
      });
    };

    this.#agent = new Agent({
      connect,
      headersTimeout: this.#timeoutMs,
      bodyTimeout: this.#timeoutMs,
    });
  }

  /** Performs a GET request. */
  get(
    url: string | URL,
    init: Omit<SafeHttpRequest, 'url' | 'method' | 'body'> = {},
  ): Promise<SafeHttpResponse> {
    return this.request({ ...init, url, method: 'GET' });
  }

  async request(req: SafeHttpRequest): Promise<SafeHttpResponse> {
    this.#checkMethod(req.method ?? 'GET');
    const maxBytes = req.maxResponseBytes ?? this.#maxResponseBytes;
    const timeoutSignal = AbortSignal.timeout(req.timeoutMs ?? this.#timeoutMs);
    const signal =
      req.signal === undefined ? timeoutSignal : AbortSignal.any([req.signal, timeoutSignal]);

    let method: SafeHttpMethod = req.method ?? 'GET';
    let body = req.body;
    let headers: Record<string, string> = { 'accept-encoding': 'gzip, deflate, br' };
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      if (!this.#dropped.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
    }

    let url = this.#checkUrl(req.url);
    const redirects: string[] = [];
    try {
      for (;;) {
        const response = await undiciRequest(url, {
          dispatcher: this.#agent,
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          signal,
        });
        const location = response.headers['location'];
        if (REDIRECT_STATUSES.has(response.statusCode) && typeof location === 'string') {
          // Decided from the headers alone: the body is never read, so a redirect cannot make
          // the client consume more than the cap (or wait on a body that never ends).
          response.body.destroy();
          if (req.redirect === 'manual') {
            const empty = Buffer.alloc(0);
            return {
              status: response.statusCode,
              headers: flattenHeaders(response.headers),
              body: empty,
              url: url.href,
              redirects,
              text: () => '',
            };
          }
          if (redirects.length >= this.#maxRedirects) {
            throw new SafeHttpError(
              'too_many_redirects',
              `More than ${String(this.#maxRedirects)} redirects`,
            );
          }
          redirects.push(url.href);
          if (!URL.canParse(location, url.href))
            throw new SafeHttpError('invalid_url', 'Invalid redirect location');
          const next = this.#checkUrl(new URL(location, url));
          if (
            response.statusCode === 303 ||
            ((response.statusCode === 301 || response.statusCode === 302) && method === 'POST')
          ) {
            method = method === 'HEAD' ? 'HEAD' : 'GET';
            body = undefined;
            headers = Object.fromEntries(
              Object.entries(headers).filter(([name]) => !name.startsWith('content-')),
            );
          }
          if (next.origin !== url.origin) {
            headers = Object.fromEntries(
              Object.entries(headers).filter(([name]) => name !== 'authorization'),
            );
          }
          url = next;
          continue;
        }

        const responseHeaders = flattenHeaders(response.headers);
        let decoded: Buffer;
        let truncated = false;
        if (method === 'HEAD') {
          await response.body.dump();
          decoded = Buffer.alloc(0);
        } else {
          const raw = await readCapped(
            response.body,
            maxBytes,
            responseHeaders,
            req.truncate === true,
          );
          truncated = raw.truncated;
          decoded = decode(raw.body, responseHeaders['content-encoding'], maxBytes);
        }
        return {
          status: response.statusCode,
          headers: responseHeaders,
          body: decoded,
          url: url.href,
          redirects,
          ...(truncated ? { truncated } : {}),
          text: () => decoded.toString('utf8'),
        };
      }
    } catch (error) {
      throw toSafeHttpError(error, timeoutSignal, req.signal);
    }
  }

  /** Performs a streamed request; see `SafeHttpStreamRequest`. */
  async stream(req: SafeHttpStreamRequest): Promise<SafeHttpStreamResponse> {
    this.#checkMethod(req.method ?? 'GET');
    const maxBytes = req.maxResponseBytes ?? this.#maxResponseBytes;
    const url = this.#checkUrl(req.url);
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      const lower = name.toLowerCase();
      if (!this.#dropped.has(lower) && lower !== 'accept-encoding') {
        headers[lower] = value;
      }
    }

    const idle = new AbortController();
    const deadline = AbortSignal.timeout(req.deadlineMs);
    const signals = [idle.signal, deadline];
    if (req.signal !== undefined) signals.push(req.signal);
    const signal = AbortSignal.any(signals);
    let idleTimer: NodeJS.Timeout | undefined;
    const stopIdle = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    const armIdle = (): void => {
      stopIdle();
      idleTimer = setTimeout(() => {
        idle.abort();
      }, req.idleTimeoutMs);
      idleTimer.unref();
    };
    const mapError = (error: unknown): SafeHttpError => {
      const known = findSafeHttpError(error);
      if (known !== null) return known;
      if (req.signal?.aborted === true)
        return new SafeHttpError('aborted', 'Request aborted', { cause: error });
      if (deadline.aborted)
        return new SafeHttpError('timeout', 'Request deadline exceeded', { cause: error });
      if (idle.signal.aborted) {
        return new SafeHttpError(
          'timeout',
          `No data received for ${String(req.idleTimeoutMs)} ms`,
          { cause: error },
        );
      }
      return toSafeHttpError(error, deadline, req.signal);
    };

    armIdle();
    let response: Dispatcher.ResponseData;
    try {
      response = await undiciRequest(url, {
        dispatcher: this.#agent,
        method: req.method ?? 'GET',
        headers,
        ...(req.body === undefined ? {} : { body: req.body }),
        signal,
        // The idle timer above replaces undici's own header and body timeouts.
        headersTimeout: 0,
        bodyTimeout: 0,
      });
    } catch (error) {
      stopIdle();
      throw mapError(error);
    }
    armIdle();

    const responseHeaders = flattenHeaders(response.headers);
    const body = response.body;
    const fail = (error: SafeHttpError): never => {
      stopIdle();
      body.destroy();
      throw error;
    };
    if (REDIRECT_STATUSES.has(response.statusCode)) {
      stopIdle();
      body.destroy();
    } else {
      const encoding = (responseHeaders['content-encoding'] ?? '').trim().toLowerCase();
      if (encoding !== '' && encoding !== 'identity') {
        fail(new SafeHttpError('unsupported_encoding', `Unsupported content-encoding ${encoding}`));
      }
      const declared = Number(responseHeaders['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        fail(
          new SafeHttpError('response_too_large', `Response larger than ${String(maxBytes)} bytes`),
        );
      }
    }

    let consumed = false;
    let size = 0;
    async function* chunks(): AsyncGenerator<Buffer> {
      try {
        for await (const chunk of body as AsyncIterable<unknown>) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          armIdle();
          size += buffer.length;
          if (size > maxBytes) {
            throw new SafeHttpError(
              'response_too_large',
              `Response larger than ${String(maxBytes)} bytes`,
            );
          }
          yield buffer;
        }
      } catch (error) {
        throw mapError(error);
      } finally {
        stopIdle();
        body.destroy();
      }
    }
    const take = (): AsyncGenerator<Buffer> => {
      if (consumed) throw new SafeHttpError('network', 'The response body was already read');
      consumed = true;
      return chunks();
    };

    return {
      status: response.statusCode,
      headers: responseHeaders,
      url: url.href,
      get body(): AsyncIterable<Buffer> {
        return take();
      },
      text: async (limit = maxBytes): Promise<string> => {
        const parts: Buffer[] = [];
        let length = 0;
        for await (const chunk of take()) {
          parts.push(chunk);
          length += chunk.length;
          if (length >= limit) break;
        }
        return Buffer.concat(parts, length).subarray(0, limit).toString('utf8');
      },
      cancel: () => {
        stopIdle();
        body.destroy();
      },
    };
  }

  /** Closes pooled connections. */
  async close(): Promise<void> {
    await this.#agent.close();
  }

  #checkMethod(method: SafeHttpMethod): void {
    if (this.#allowedMethods !== null && !this.#allowedMethods.has(method)) {
      throw new SafeHttpError('method_not_allowed', `Method ${method} is not allowed`);
    }
  }

  #checkUrl(input: string | URL): URL {
    if (typeof input === 'string' && !URL.canParse(input))
      throw new SafeHttpError('invalid_url', 'Invalid URL');
    const url = new URL(input);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new SafeHttpError('invalid_url', `Unsupported scheme ${url.protocol}`);
    }
    if (url.username !== '' || url.password !== '')
      throw new SafeHttpError('invalid_url', 'Credentials in URL');
    if (!this.#allowed.has(url))
      throw new SafeHttpError('origin_not_allowed', `Origin ${url.origin} is not allowed`);
    const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
    if (isIP(host) !== 0 && this.#loopbackOnly && !isLoopbackAddress(host)) {
      throw new SafeHttpError('address_not_allowed', 'Non-loopback address');
    }
    return url;
  }
}

async function readCapped(
  body: Dispatcher.ResponseData['body'],
  maxBytes: number,
  headers: Readonly<Record<string, string>>,
  truncate: boolean,
): Promise<{ readonly body: Buffer; readonly truncated: boolean }> {
  const declared = Number(headers['content-length']);
  if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
    body.destroy();
    throw new SafeHttpError('response_too_large', `Response larger than ${String(maxBytes)} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body as AsyncIterable<unknown>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (truncate && size + buffer.length > maxBytes) {
      chunks.push(buffer.subarray(0, maxBytes - size));
      body.destroy();
      return { body: Buffer.concat(chunks, maxBytes), truncated: true };
    }
    size += buffer.length;
    if (size > maxBytes) {
      body.destroy();
      throw new SafeHttpError(
        'response_too_large',
        `Response larger than ${String(maxBytes)} bytes`,
      );
    }
    chunks.push(buffer);
  }
  return { body: Buffer.concat(chunks, size), truncated: false };
}

function decode(raw: Buffer, encoding: string | undefined, maxBytes: number): Buffer {
  const name = (encoding ?? '').trim().toLowerCase();
  const options = { maxOutputLength: Math.max(maxBytes, 1) };
  try {
    switch (name) {
      case '':
      case 'identity':
        return raw;
      case 'gzip':
      case 'x-gzip':
        return gunzipSync(raw, options);
      case 'deflate':
        return inflateSync(raw, options);
      case 'br':
        return brotliDecompressSync(raw, options);
      default:
        throw new SafeHttpError('unsupported_encoding', `Unsupported content-encoding ${name}`);
    }
  } catch (error) {
    if (error instanceof SafeHttpError) throw error;
    if (error instanceof RangeError) {
      throw new SafeHttpError(
        'response_too_large',
        `Decompressed response larger than ${String(maxBytes)} bytes`,
      );
    }
    throw new SafeHttpError('network', 'Could not decode response body', { cause: error });
  }
}

function findSafeHttpError(error: unknown): SafeHttpError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof SafeHttpError) return current;
    if (current instanceof AggregateError) {
      const inner = current.errors.find((e) => e instanceof SafeHttpError);
      if (inner instanceof SafeHttpError) return inner;
    }
    current = current.cause;
  }
  return null;
}

function toSafeHttpError(
  error: unknown,
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): SafeHttpError {
  const known = findSafeHttpError(error);
  if (known !== null) return known;
  if (timeoutSignal.aborted)
    return new SafeHttpError('timeout', 'Request timed out', { cause: error });
  if (callerSignal?.aborted === true)
    return new SafeHttpError('aborted', 'Request aborted', { cause: error });
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  if (
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  ) {
    return new SafeHttpError('timeout', 'Request timed out', { cause: error });
  }
  return new SafeHttpError('network', error instanceof Error ? error.message : 'Network error', {
    cause: error,
  });
}
