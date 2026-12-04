import type { Readable, Writable } from 'node:stream';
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
  readonly engineVersion: string;
  /** Optional external stop signal (for example SIGTERM). */
  readonly signal?: AbortSignal;
}

function isShutdownRequest(frame: unknown): boolean {
  return (
    typeof frame === 'object' &&
    frame !== null &&
    (frame as { method?: unknown }).method === 'engine.shutdown'
  );
}

/** Runs the NDJSON JSON-RPC server until `engine.shutdown`, end of stdin or abort. Resolves to the exit code. */
export function runEngine(io: EngineIo): Promise<number> {
  const { stdin, stdout, stderr, engineVersion, signal } = io;
  const decoder = new FrameDecoder();
  const pending = new Set<Promise<void>>();
  let stopping = false;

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
      stdin.removeListener('data', onData);
      await Promise.allSettled([...pending]);
      resolve(0);
    };

    const handlers: MethodHandlers = {
      'engine.ping': ({ message }) =>
        Promise.resolve({ message, engineVersion, receivedAt: Date.now() }),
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

    const onData = (chunk: string): void => {
      for (const frame of decoder.push(chunk)) {
        if (stopping) break;
        // Frames queued behind a shutdown request are not served.
        if (isShutdownRequest(frame)) stopping = true;
        const task = handle(frame).finally(() => pending.delete(task));
        pending.add(task);
      }
    };

    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.on('end', () => void finish());
    stdin.on('error', (error) => {
      stderr.write(`engine: stdin error: ${error.message}\n`);
      void finish();
    });
    signal?.addEventListener('abort', () => void finish(), { once: true });
    if (signal?.aborted) void finish();
  });
}
