// Small deterministic helpers of the run pipeline: attach-URL checks (SPEC §4.6), event redaction
// (SPEC §11.1) and the startup diagnosis that ends a run whose app did not come up (SPEC §3.1).

import { lookup } from 'node:dns/promises';
import { connect, isIP } from 'node:net';
import { isLoopbackAddress } from '../network/safe-http-client.js';
import { normaliseOrigin, OriginError } from '../network/origin-set.js';
import type { PathPolicy } from '../policy/path-policy.js';
import {
  FindingSchema,
  RunEventSchema,
  matchUrlPattern,
  parseUrlPattern,
  type ParsedUrlPattern,
  type RunEvent,
  type RunTarget,
} from '@verdict/shared';
import type { Redactor } from '../security/redactor.js';
import { readProjectDotEnvSecrets } from '../trust/workspace-secrets.js';

export interface AttachTarget {
  /** The URL to start crawling from (credentials and fragment refused or dropped). */
  readonly url: string;
  readonly origin: string;
  readonly loopback: boolean;
}

export class AttachUrlError extends Error {
  override readonly name = 'AttachUrlError';
}

/** `localhost`, `*.localhost`, 127.0.0.0/8, `::1` and the bind-all addresses are loopback. */
export function isLoopbackHost(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (name === '0.0.0.0' || name === '[::]') return true;
  return isLoopbackAddress(name);
}

/** Validates an attach URL: `http:`/`https:`, no credentials; reports whether it is loopback. */
export function parseAttachUrl(input: string): AttachTarget {
  if (!URL.canParse(input)) throw new AttachUrlError('the attach URL is not an absolute URL');
  const url = new URL(input);
  let origin: string;
  try {
    origin = normaliseOrigin(url);
  } catch (error) {
    const reason = error instanceof OriginError ? error.message : 'invalid origin';
    throw new AttachUrlError(`the attach URL is not usable: ${reason}`);
  }
  url.hash = '';
  const start = new URL(`${url.pathname}${url.search}`, origin);
  return { url: start.href, origin, loopback: isLoopbackHost(url.hostname) };
}

/** Every address `hostname` resolves to through the system resolver. */
export async function lookupHost(hostname: string): Promise<readonly string[]> {
  const addresses = await lookup(hostname, { all: true, order: 'verbatim' });
  return addresses.map((entry) => entry.address);
}

export type HostPin =
  | { readonly kind: 'literal' }
  | { readonly kind: 'pinned'; readonly host: string; readonly address: string }
  | { readonly kind: 'unresolved' }
  | { readonly kind: 'refused'; readonly addresses: readonly string[] };

/** Whether a TCP connection to `address`:`port` is accepted within `timeoutMs`. */
export function acceptsConnection(
  address: string,
  port: number,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port });
    const done = (accepted: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(accepted);
    };
    const timer = setTimeout(() => {
      done(false);
    }, timeoutMs);
    socket.once('connect', () => {
      done(true);
    });
    socket.once('error', () => {
      done(false);
    });
  });
}

/**
 * Decides the pin of a loopback attach host (SPEC §4.6): the browser and the network policy
 * connect to the pinned address only, so a later DNS change cannot move crawl traffic. An address
 * literal needs none. A name must resolve to loopback addresses only. Of several addresses, the
 * first that `accepts` a connection is pinned (`localhost` often resolves to `::1` first while a
 * server listens on `127.0.0.1` only); otherwise the first. A name that does not resolve is left
 * to the browser's own loopback handling of `localhost` names.
 */
export async function pinLoopbackHost(
  hostname: string,
  resolve: (hostname: string) => Promise<readonly string[]>,
  accepts?: (address: string) => Promise<boolean>,
): Promise<HostPin> {
  const bare = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  if (isIP(bare) !== 0) return { kind: 'literal' };
  let addresses: readonly string[];
  try {
    addresses = await resolve(bare);
  } catch {
    return { kind: 'unresolved' };
  }
  const first = addresses[0];
  if (first === undefined) return { kind: 'unresolved' };
  if (addresses.some((address) => !isLoopbackAddress(address))) {
    return { kind: 'refused', addresses };
  }
  let address = first;
  if (accepts !== undefined && addresses.length > 1) {
    for (const candidate of addresses) {
      if (await accepts(candidate)) {
        address = candidate;
        break;
      }
    }
  }
  return { kind: 'pinned', host: bare.toLowerCase(), address };
}

/**
 * The target as it may be stored and shown (SPEC §11.1): an attach URL keeps only its origin and
 * redacted path; query, fragment and credentials are dropped. The navigation URL stays in memory.
 */
export function displayTarget(target: RunTarget, redactor: Redactor): RunTarget {
  if (target.kind === 'managed') return target;
  let url = target.url;
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    url = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } else {
    url = url.replace(/[?#].*$/s, '');
  }
  return { ...target, url: redactor.redact(url) };
}

interface SchemaDef {
  readonly type: string;
  readonly innerType?: unknown;
  readonly element?: unknown;
  readonly shape?: Readonly<Record<string, unknown>>;
  readonly options?: readonly unknown[];
  readonly valueType?: unknown;
  readonly in?: unknown;
  readonly out?: unknown;
  readonly getter?: () => unknown;
}

function defOf(schema: unknown): SchemaDef | undefined {
  if (schema === null || typeof schema !== 'object' || !('_zod' in schema)) return undefined;
  const zod = (schema as { _zod?: { def?: SchemaDef } })._zod;
  return zod?.def;
}

function parses(schema: unknown, value: unknown): boolean {
  const candidate = schema as { safeParse?: (input: unknown) => { success: boolean } };
  return typeof candidate.safeParse === 'function' && candidate.safeParse(value).success;
}

/**
 * Redacts the content-bearing strings of `value` as described by its zod `schema` (SPEC §11.1).
 * Discriminators, literals and enum values are structure, never content: they are kept as they
 * are, so a secret that happens to equal `completed` cannot corrupt an event. Anything the
 * schema does not describe is redacted entirely.
 */
export function redactBySchema<T>(schema: unknown, value: T, redactor: Redactor): T {
  const identifiers = schema === RunEventSchema ? scannerIdentifiers(value as RunEvent) : undefined;
  return walkSchema(schema, value, redactor, identifiers) as T;
}

/** Only scanner-owned findings and the scorer's copies carry prepared scanner targets. */
function scannerIdentifiers(event: RunEvent): WeakSet<object> {
  const identifiers = new WeakSet<object>();
  const mark = (finding: {
    readonly source: string;
    readonly category?: string | undefined;
  }): void => {
    if (finding.source === 'scanner' && finding.category === 'security') identifiers.add(finding);
  };
  if (event.type === 'finding') mark(event.finding);
  if (event.type === 'run_finished') event.summary.findings?.forEach(mark);
  const score =
    event.type === 'score_updated'
      ? event.score
      : event.type === 'run_finished'
        ? event.summary.score
        : null;
  for (const found of score?.breakdown?.security?.counted ?? []) identifiers.add(found);
  return identifiers;
}

function walkSchema(
  schema: unknown,
  value: unknown,
  redactor: Redactor,
  identifiers: WeakSet<object> | undefined,
): unknown {
  const def = defOf(schema);
  if (def === undefined) return walk(value, redactor);
  const next = (part: unknown, item: unknown): unknown =>
    walkSchema(part, item, redactor, identifiers);
  switch (def.type) {
    case 'string':
      return typeof value === 'string' ? redactor.redact(value) : walk(value, redactor);
    case 'literal':
    case 'enum':
    case 'number':
    case 'int':
    case 'boolean':
    case 'null':
    case 'undefined':
      return parses(schema, value) ? value : walk(value, redactor);
    case 'optional':
    case 'nullable':
    case 'default':
    case 'readonly':
    case 'nonoptional':
      return value === undefined || value === null ? value : next(def.innerType, value);
    case 'array':
      return Array.isArray(value)
        ? value.map((item: unknown) => next(def.element, item))
        : walk(value, redactor);
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return walk(value, redactor);
      }
      const shape = def.shape ?? {};
      const result: Record<string, unknown> = {};
      const scannerOwned = identifiers?.has(value) === true;
      for (const [key, item] of Object.entries(value)) {
        if (scannerOwned && (key === 'ruleId' || key === 'target' || key === 'groupKey')) {
          result[key] = item;
          continue;
        }
        result[key] = Object.hasOwn(shape, key) ? next(shape[key], item) : walk(item, redactor);
      }
      return result;
    }
    case 'record': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return walk(value, redactor);
      }
      const result: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        result[key] = next(def.valueType, item);
      }
      return result;
    }
    case 'union': {
      const option = (def.options ?? []).find((candidate) => parses(candidate, value));
      return option === undefined ? walk(value, redactor) : next(option, value);
    }
    case 'pipe':
      // FindingSchema drops absent verification before checking the object fields.
      return next(schema === FindingSchema ? def.out : def.in, value);
    case 'lazy':
      return def.getter === undefined ? walk(value, redactor) : next(def.getter(), value);
    default:
      return walk(value, redactor);
  }
}

/** Replaces every string in a JSON-like value with its redacted form. */
export function redactDeep<T>(value: T, redactor: Redactor): T {
  return walk(value, redactor) as T;
}

function walk(value: unknown, redactor: Redactor): unknown {
  if (typeof value === 'string') return redactor.redact(value);
  if (Array.isArray(value)) return value.map((item: unknown) => walk(item, redactor));
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) result[key] = walk(item, redactor);
    return result;
  }
  return value;
}

/** Values of `.env*` files (except `.env.example`) in the given directories (SPEC §11.1). */
export function readDotEnvSecrets(
  paths: PathPolicy,
  directories: readonly string[] = [''],
): Promise<string[]> {
  return readProjectDotEnvSecrets(paths, directories);
}

const STARTUP_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/EADDRINUSE|address already in use/i, 'its port is already in use by another process'],
  [
    /Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/,
    'a module is missing; dependencies may not be installed',
  ],
  [
    /command not found|is not recognized as an internal or external command|ENOENT/i,
    'a command it runs was not found; dependencies may not be installed',
  ],
  [/EACCES|permission denied/i, 'it was denied a permission it needs'],
  [/SyntaxError/, 'its code failed to parse (SyntaxError)'],
];

/** One deterministic line per failed service: its error plus a known cause from its stderr. */
export function diagnoseService(
  name: string,
  error: string | undefined,
  stderrTail: readonly string[],
): string {
  const text = stderrTail.join('\n');
  const cause = STARTUP_PATTERNS.find(([pattern]) => pattern.test(text))?.[1];
  const base = `${name}: ${error ?? 'did not start'}`;
  return cause === undefined ? base : `${base}; ${cause}`;
}

/** Rejects as soon as `signal` aborts, without waiting for `promise`. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('aborted');
}

/** Resolves after `ms` or when `signal` aborts, whichever is first. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Converts a discovered route's parameters (`[id]`, `:id`, `{id}`) to the URL pattern grammar. */
function routePattern(path: string): string {
  return path
    .split('/')
    .map((segment) => {
      if (/^\[\[\.\.\.[^\]]+\]\]$/.test(segment)) return '**';
      if (/^\[\.\.\.[^\]]+\]$/.test(segment)) return '*/**';
      if (/^(?:\[[^\]]+\]|:[\w-]+|\{[\w-]+\})$/.test(segment)) return '*';
      return segment;
    })
    .join('/');
}

/**
 * Whether a spec's `goto` path still exists: it matches a discovered route (parameters as
 * wildcards) or a page the crawler reached in this run (SPEC §3.4, retirement on a vanished route).
 */
export function routeChecker(
  routes: readonly string[],
  pageUrls: readonly string[],
): (path: string) => boolean {
  const literal = new Set<string>();
  const patterns: ParsedUrlPattern[] = [];
  for (const route of routes) {
    const pathname = route.split('?')[0] ?? route;
    const parsed = parseUrlPattern(routePattern(pathname));
    if (parsed.ok) patterns.push(parsed.pattern);
    else literal.add(pathname);
  }
  for (const url of pageUrls) {
    const parsed = URL.parse(url);
    if (parsed !== null) literal.add(parsed.pathname);
  }
  return (path) => {
    const parsed = URL.parse(path, 'http://localhost');
    if (parsed === null) return true;
    const pathname = parsed.pathname;
    return literal.has(pathname) || patterns.some((pattern) => matchUrlPattern(pattern, pathname));
  };
}
