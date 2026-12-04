// Small deterministic helpers of the run pipeline: attach-URL checks (SPEC §4.6), event redaction
// (SPEC §11.1) and the startup diagnosis that ends a run whose app did not come up (SPEC §3.1).

import { join } from 'node:path';
import { isLoopbackAddress } from '../network/safe-http-client.js';
import { normaliseOrigin, OriginError } from '../network/origin-set.js';
import type { PathPolicy } from '../policy/path-policy.js';
import { loadDotEnvSecrets } from '../security/dotenv.js';
import type { Redactor } from '../security/redactor.js';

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
export async function readDotEnvSecrets(
  paths: PathPolicy,
  directories: readonly string[] = [''],
): Promise<string[]> {
  const files: { name: string; content: string }[] = [];
  for (const directory of directories) {
    const absolute = join(paths.root, directory);
    let names: string[];
    try {
      names = await paths.listDir(absolute);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('.env') || name === '.env.example') continue;
      try {
        files.push({ name, content: await paths.readFile(join(absolute, name)) });
      } catch {
        // Unreadable or not a regular file: nothing to learn from it.
      }
    }
  }
  return loadDotEnvSecrets(files);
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
