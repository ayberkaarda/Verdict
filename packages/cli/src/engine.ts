import type { Readable, Writable } from 'node:stream';
import type { LlmFallbackRequest } from '@verdict/core';
import {
  FRAME_OVERSIZE,
  FrameDecoder,
  JSON_RPC_ERROR_CODES,
  contract,
  dispatchRequest,
  encodeFrame,
  type JsonRpcResponse,
  type MethodHandlers,
} from '@verdict/shared';

export interface EngineIo {
  readonly stdin: Readable;
  /** Reserved for protocol frames; nothing else is ever written here. */
  readonly stdout: Writable;
  /** Diagnostics only. */
  readonly stderr: Writable;
  /** The contract handlers (from core's `createEngineHandlers`); shutdown is handled here. */
  readonly handlers: Omit<MethodHandlers, 'engine.shutdown'>;
  /** Optional external stop signal (for example SIGTERM). */
  readonly signal?: AbortSignal;
}

/**
 * How the stdio host decides a run whose model provider cannot be used: the desktop shows the
 * question and answers with `engine.run.llmFallback.answer`; the run waits at most until its
 * deadline.
 */
export const STDIO_LLM_FALLBACK = 'answer';

/**
 * The stdio host's warning when no answer came before the run's deadline and the run continues
 * without a model (Phase 1 smoke tests). The message arrives redacted.
 */
export function warnNoFallbackAnswer(stderr: Writable): (request: LlmFallbackRequest) => void {
  return (request) => {
    stderr.write(
      `engine: warning: run ${request.runId}: ${request.message}; no answer before the run deadline, continuing without a model (smoke tests only)\n`,
    );
  };
}

/** A frame that names `engine.shutdown`; whether it is a valid request is decided by dispatch. */
function namesShutdown(frame: unknown): boolean {
  return (
    typeof frame === 'object' &&
    frame !== null &&
    (frame as { method?: unknown }).method === 'engine.shutdown'
  );
}

/**
 * Runs the NDJSON JSON-RPC server until `engine.shutdown`, end of stdin or abort. Resolves to the
 * exit code.
 *
 * Requests are dispatched as they arrive, except that a frame naming `engine.shutdown` is a
 * barrier: later frames wait until it is answered. Shutdown is committed only by the handler, which
 * runs after JSON-RPC and params validation; a rejected shutdown releases the waiting frames in
 * order, an accepted one drops them.
 */
export function runEngine(io: EngineIo): Promise<number> {
  const { stdin, stdout, stderr, signal } = io;
  const decoder = new FrameDecoder();
  const pending = new Set<Promise<void>>();
  const queue: unknown[] = [];
  let stopping = false;
  let barrier = false;

  return new Promise<number>((resolve) => {
    let finished = false;

    const write = (response: JsonRpcResponse): Promise<void> =>
      new Promise((done) => {
        stdout.write(encodeFrame(response), () => {
          done();
        });
      });

    const finish = async (): Promise<void> => {
      if (finished) return;
      finished = true;
      queue.length = 0;
      stdin.removeListener('data', onData);
      await Promise.allSettled([...pending]);
      resolve(0);
    };

    const handlers: MethodHandlers = {
      ...io.handlers,
      'engine.shutdown': () => {
        stopping = true;
        return Promise.resolve({ ok: true as const });
      },
    };

    const handle = async (frame: unknown): Promise<void> => {
      if (frame === FRAME_OVERSIZE) {
        stderr.write('engine: discarded an oversized request line\n');
        await write({
          jsonrpc: '2.0',
          id: null,
          error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST, message: 'Request too large' },
        });
        return;
      }
      const response = await dispatchRequest(contract, handlers, frame);
      await write(response);
      if (stopping) void finish();
    };

    const track = (task: Promise<void>): void => {
      const tracked = task.finally(() => pending.delete(tracked));
      pending.add(tracked);
    };

    const pump = (): void => {
      while (!barrier && !stopping && !finished && queue.length > 0) {
        const frame = queue.shift();
        if (namesShutdown(frame)) {
          barrier = true;
          track(
            handle(frame).finally(() => {
              barrier = false;
              pump();
            }),
          );
        } else {
          track(handle(frame));
        }
      }
    };

    const onData = (chunk: string): void => {
      if (stopping || finished) return;
      queue.push(...decoder.push(chunk));
      pump();
    };

    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.on('end', () => {
      // Frames held behind a pending shutdown are still served (or dropped) before exiting.
      const drain = async (): Promise<void> => {
        while (!finished && (barrier || queue.length > 0)) {
          await Promise.allSettled([...pending]);
        }
        await finish();
      };
      void drain();
    });
    stdin.on('error', (error) => {
      stderr.write(`engine: stdin error: ${error.message}\n`);
      void finish();
    });
    signal?.addEventListener('abort', () => void finish(), { once: true });
    if (signal?.aborted) void finish();
  });
}
