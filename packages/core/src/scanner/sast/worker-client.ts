import { addAbortListener } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { ScanBatchResult, SourceFile } from './rules.js';

// Source runs resolve the worker's relative .js imports to the matching TypeScript files.
const SOURCE_RESOLVER = `data:text/javascript,${encodeURIComponent(`
export function resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith('.ts') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js')) {
    return nextResolve(specifier.slice(0, -3) + '.ts', context);
  }
  return nextResolve(specifier, context);
}
`)}`;
const SOURCE_LOADER = `data:text/javascript,${encodeURIComponent(`
import { register } from 'node:module';
register(${JSON.stringify(SOURCE_RESOLVER)});
`)}`;

export function createScannerWorker(signal: AbortSignal): {
  readonly scan: (batch: readonly SourceFile[]) => Promise<ScanBatchResult>;
  readonly close: () => Promise<void>;
} {
  signal.throwIfAborted();
  const moduleUrl = new URL(import.meta.url);
  const fromSource = moduleUrl.pathname.endsWith('.ts');
  const entry = new URL(fromSource ? './sast-worker.ts' : './sast-worker.js', moduleUrl);
  const worker = new Worker(entry, {
    execArgv: fromSource ? ['--experimental-strip-types', '--import', SOURCE_LOADER] : [],
  });
  let pending:
    { resolve: (result: ScanBatchResult) => void; reject: (error: Error) => void } | undefined;
  let termination: Promise<void> | undefined;
  let stopped = false;
  const stop = (): Promise<void> => {
    stopped = true;
    pending?.reject(new Error('The SAST worker stopped before completing its batch'));
    pending = undefined;
    termination ??= worker.terminate().then(
      () => undefined,
      () => undefined,
    );
    return termination;
  };
  const subscription = addAbortListener(signal, () => void stop());
  worker.on('message', (result: ScanBatchResult) => {
    pending?.resolve(result);
    pending = undefined;
  });
  worker.on('messageerror', () => void stop());
  worker.on('error', () => void stop());
  worker.once('exit', () => {
    stopped = true;
    pending?.reject(new Error('The SAST worker exited before completing its batch'));
    pending = undefined;
  });
  return {
    scan(batch) {
      if (stopped || signal.aborted || pending !== undefined) {
        return Promise.reject(new Error('The SAST worker is unavailable'));
      }
      return new Promise<ScanBatchResult>((resolve, reject) => {
        pending = { resolve, reject };
        try {
          worker.postMessage(batch);
        } catch (error) {
          pending = undefined;
          reject(error instanceof Error ? error : new Error('Could not send the SAST batch'));
        }
      });
    },
    close() {
      subscription[Symbol.dispose]();
      return stop();
    },
  };
}
