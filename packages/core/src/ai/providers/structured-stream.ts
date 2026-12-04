import type { StreamChunk, StructuredStream, TokenUsage } from '../provider.js';
import { toProviderError, type ProviderError } from './errors.js';

/** Emits one text delta; empty deltas are dropped. */
export type EmitChunk = (text: string) => void;

/**
 * Runs a producer right away and exposes its deltas as a `StructuredStream`. Chunks are buffered
 * until read; after a failure the chunks that arrived before it are still delivered, then the
 * iterator throws the same `ProviderError` that `done` rejects with.
 */
export function createStructuredStream(
  produce: (emit: EmitChunk) => Promise<TokenUsage>,
): StructuredStream {
  const buffer: string[] = [];
  let waiter: (() => void) | null = null;
  let finished = false;
  let failure: ProviderError | null = null;

  const wake = (): void => {
    const resolve = waiter;
    waiter = null;
    resolve?.();
  };
  const emit: EmitChunk = (text) => {
    if (finished || text === '') return;
    buffer.push(text);
    wake();
  };

  const done = (async (): Promise<{ readonly usage: TokenUsage }> => {
    try {
      const usage = await produce(emit);
      return { usage };
    } catch (error) {
      failure = toProviderError(error);
      throw failure;
    } finally {
      finished = true;
      wake();
    }
  })();
  // A consumer may only read the chunks; the rejection is still delivered through the iterator.
  done.catch(() => undefined);

  let iterating = false;
  const chunks: AsyncIterable<StreamChunk> = {
    [Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
      if (iterating) throw new Error('A structured stream can be read only once');
      iterating = true;
      return {
        async next(): Promise<IteratorResult<StreamChunk>> {
          for (;;) {
            const text = buffer.shift();
            if (text !== undefined) return { value: { text }, done: false };
            if (finished) {
              if (failure !== null) throw failure;
              return { value: undefined, done: true };
            }
            await new Promise<void>((resolve) => {
              waiter = resolve;
            });
          }
        },
      };
    },
  };

  return { chunks, done };
}
