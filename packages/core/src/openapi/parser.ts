import { addAbortListener } from 'node:events';
import { Worker } from 'node:worker_threads';
import { OPENAPI_MAX_DOCUMENT_BYTES } from './limits.js';
import type { OpenApiParseResult } from './types.js';

// Source-only runs have no emitted JavaScript. The worker uses Node's type stripping and
// resolves the parser's relative JavaScript imports to their TypeScript sources in that case.
const SOURCE_RESOLVER = `data:text/javascript,${encodeURIComponent(`
export function resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith('.ts') && specifier.startsWith('./') && specifier.endsWith('.js')) {
    return nextResolve(specifier.slice(0, -3) + '.ts', context);
  }
  return nextResolve(specifier, context);
}
`)}`;
const SOURCE_LOADER = `data:text/javascript,${encodeURIComponent(`
import { register } from 'node:module';
register(${JSON.stringify(SOURCE_RESOLVER)});
`)}`;

function parseInWorker(text: string, signal?: AbortSignal): Promise<OpenApiParseResult> {
  const moduleUrl = new URL(import.meta.url);
  const fromSource = moduleUrl.pathname.endsWith('.ts');
  const entry = new URL(fromSource ? './parser-worker.ts' : './parser-worker.js', moduleUrl);
  const worker = new Worker(entry, {
    workerData: text,
    execArgv: fromSource ? ['--experimental-strip-types', '--import', SOURCE_LOADER] : [],
  });
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const result = new Promise<OpenApiParseResult>((resolve, reject) => {
    if (signal !== undefined) {
      subscription = addAbortListener(signal, () => {
        void worker.terminate().catch(() => undefined);
        reject(new Error('OpenAPI parsing aborted'));
      });
    }
    worker.once('message', resolve);
    worker.once('messageerror', reject);
    worker.once('error', reject);
    worker.once('exit', () => {
      reject(new Error('The OpenAPI parser stopped without a result'));
    });
  });
  return result.finally(() => {
    subscription?.[Symbol.dispose]();
  });
}

/** Parses a bounded OpenAPI 3.x or Swagger 2.0 document without resolving external references. */
export async function parseOpenApi(
  input: string | Uint8Array,
  signal?: AbortSignal,
): Promise<OpenApiParseResult> {
  signal?.throwIfAborted();
  const size = typeof input === 'string' ? Buffer.byteLength(input, 'utf8') : input.byteLength;
  if (size > OPENAPI_MAX_DOCUMENT_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      message: `The document is larger than ${String(OPENAPI_MAX_DOCUMENT_BYTES)} bytes`,
    };
  }
  const text = typeof input === 'string' ? input : Buffer.from(input).toString('utf8');
  try {
    const result = await parseInWorker(text, signal);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: 'invalid_syntax', message: message.slice(0, 300) };
  }
}
