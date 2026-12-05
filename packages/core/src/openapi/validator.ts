import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { OPENAPI_VALIDATION_TIMEOUT_MS } from './limits.js';
import type { JsonObject } from './pointer.js';

// Response body validation (SPEC §9.4): ajv with `allErrors: false`, schema compilation plus
// validation bounded to 2 s. ajv runs synchronously and a document's `pattern` can backtrack
// catastrophically, so both steps run in a short-lived worker thread with a small heap; the worker
// is terminated when the budget is spent, which is the only way to stop a synchronous regular
// expression. The worker's code is the fixed source below; the schema and the body reach it as
// data only.

export type BodyValidation =
  | { readonly kind: 'valid' }
  | { readonly kind: 'invalid'; readonly instancePath: string; readonly message: string }
  | { readonly kind: 'invalid_json' }
  | { readonly kind: 'schema_error'; readonly message: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'aborted' };

const require = createRequire(import.meta.url);

const WORKER_SOURCE = `
'use strict';
(function main() {
const { parentPort, workerData } = require('node:worker_threads');
const ajvModule = require(workerData.ajvPath);
const formatsModule = require(workerData.formatsPath);
const Ajv = ajvModule.default || ajvModule;
const addFormats = formatsModule.default || formatsModule;
let data;
try {
  data = JSON.parse(workerData.body);
} catch {
  parentPort.postMessage({ kind: 'invalid_json' });
  return;
}
let validate;
try {
  const ajv = new Ajv({ allErrors: false, strict: false, logger: false, validateSchema: false });
  addFormats(ajv);
  validate = ajv.compile(workerData.schema);
} catch (error) {
  parentPort.postMessage({ kind: 'schema_error', message: String((error && error.message) || error).slice(0, 300) });
  return;
}
if (validate(data)) {
  parentPort.postMessage({ kind: 'valid' });
} else {
  const first = (validate.errors && validate.errors[0]) || {};
  parentPort.postMessage({
    kind: 'invalid',
    instancePath: String(first.instancePath || ''),
    message: String(first.message || 'does not match the schema'),
  });
}
})();
`;

/** Extra time for the worker to start before the validation budget begins. */
const STARTUP_ALLOWANCE_MS = 5000;

function isValidation(value: unknown): value is BodyValidation {
  if (typeof value !== 'object' || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return (
    kind === 'valid' || kind === 'invalid' || kind === 'invalid_json' || kind === 'schema_error'
  );
}

export interface ValidateBodyOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Parses `body` as JSON and validates it against `schema` within the time budget. */
export function validateBody(
  schema: JsonObject,
  body: string,
  options: ValidateBodyOptions = {},
): Promise<BodyValidation> {
  const timeoutMs = options.timeoutMs ?? OPENAPI_VALIDATION_TIMEOUT_MS;
  if (options.signal?.aborted === true) return Promise.resolve({ kind: 'aborted' });
  return new Promise<BodyValidation>((resolve) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        ajvPath: require.resolve('ajv'),
        formatsPath: require.resolve('ajv-formats'),
        schema,
        body,
      },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    let settled = false;
    let budget: NodeJS.Timeout | undefined;
    const startup = setTimeout(() => {
      finish({ kind: 'timeout' });
    }, timeoutMs + STARTUP_ALLOWANCE_MS);
    const onAbort = (): void => {
      finish({ kind: 'aborted' });
    };
    function finish(result: BodyValidation): void {
      if (settled) return;
      settled = true;
      clearTimeout(startup);
      if (budget !== undefined) clearTimeout(budget);
      options.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      resolve(result);
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('online', () => {
      budget = setTimeout(() => {
        finish({ kind: 'timeout' });
      }, timeoutMs);
    });
    worker.once('message', (message: unknown) => {
      finish(
        isValidation(message)
          ? message
          : { kind: 'schema_error', message: 'Unexpected validator reply' },
      );
    });
    worker.once('error', (error: Error) => {
      finish({ kind: 'schema_error', message: error.message.slice(0, 300) });
    });
    worker.once('exit', () => {
      finish({ kind: 'schema_error', message: 'The validator stopped without a result' });
    });
  });
}
