import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { OriginSet } from '../../../src/network/origin-set.js';
import { SafeHttpClient } from '../../../src/network/safe-http-client.js';

// A loopback HTTP server that records every request and replays recorded provider answers
// (fixtures/**) frame by frame, with optional delays, byte trickle, stalls and disconnects.

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

export type MockHandler = (req: RecordedRequest, res: ServerResponse) => void | Promise<void>;

export interface MockServer {
  /** `http://127.0.0.1:<port>` */
  readonly origin: string;
  readonly requests: RecordedRequest[];
  /** Handlers keyed by `METHOD /path` (query string ignored); each call shifts the queue if it is an array. */
  route(key: string, handler: MockHandler | MockHandler[]): void;
  close(): Promise<void>;
}

export async function startMockServer(): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const routes = new Map<string, MockHandler | MockHandler[]>();
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => parts.push(chunk));
    req.on('end', () => {
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(parts).toString('utf8'),
      };
      requests.push(recorded);
      const path = new URL(recorded.url, 'http://mock').pathname;
      const entry = routes.get(`${recorded.method} ${path}`);
      const handler = Array.isArray(entry) ? entry.shift() : entry;
      if (handler === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"no route"}');
        return;
      }
      void Promise.resolve(handler(recorded, res)).catch(() => {
        res.destroy();
      });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    requests,
    route: (key, handler) => {
      routes.set(key, handler);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}

const FIXTURES = new URL('./fixtures/', import.meta.url);

export function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), 'utf8');
}

/** Line terminators a server may legally send: SSE allows all three, NDJSON lines may end in CRLF. */
export const LINE_ENDINGS = [
  { name: 'LF', eol: '\n' },
  { name: 'CRLF', eol: '\r\n' },
  { name: 'CR', eol: '\r' },
] as const;

export type LineEnding = (typeof LINE_ENDINGS)[number]['eol'];

/** Rewrites every line terminator (CRLF, CR or LF) of a recorded stream to `eol`. */
export function withLineEnding(raw: string, eol: LineEnding): string {
  return raw.replace(/\r\n|\r|\n/g, eol);
}

/** The line terminator a recorded stream uses. */
function lineEndingOf(raw: string): LineEnding {
  if (raw.includes('\r\n')) return '\r\n';
  return raw.includes('\r') ? '\r' : '\n';
}

/** Splits a recorded stream into the frames the server sent: SSE events or NDJSON lines. */
export function framesOf(raw: string): string[] {
  const eol = lineEndingOf(raw);
  const separator = raw.includes(eol + eol) ? eol + eol : eol;
  return raw
    .split(separator)
    .filter((frame) => frame !== '')
    .map((frame) => frame + separator);
}

/** Frames up to and including the one that completes the second array element (`/about`). */
export function framesThroughTwoElements(frames: readonly string[]): string[] {
  const index = frames.findIndex((frame) => frame.includes('/about'));
  if (index === -1) throw new Error('Fixture has no second element');
  return frames.slice(0, index + 1);
}

export interface ReplayOptions {
  readonly status?: number;
  readonly contentType: string;
  readonly frames: readonly string[];
  /** Delay before each frame. */
  readonly frameDelayMs?: number;
  /** Write each frame in pieces of this many bytes, `trickleDelayMs` apart. */
  readonly trickleBytes?: number;
  readonly trickleDelayMs?: number;
  /** After the frames: `end` (default), `stall` (keep the connection open) or `disconnect`. */
  readonly after?: 'end' | 'stall' | 'disconnect';
  /** Awaited after the frame with this index has been written. */
  readonly gate?: { readonly afterFrame: number; readonly wait: Promise<void> };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Read through a function so the check is not narrowed away between awaits. */
function isClosed(res: ServerResponse): boolean {
  return res.destroyed;
}

export function replay(options: ReplayOptions): MockHandler {
  return async (_req, res) => {
    res.writeHead(options.status ?? 200, {
      'content-type': options.contentType,
      'cache-control': 'no-cache',
    });
    res.flushHeaders();
    for (const [index, frame] of options.frames.entries()) {
      if (isClosed(res)) return;
      if (options.frameDelayMs !== undefined) await sleep(options.frameDelayMs);
      if (options.trickleBytes === undefined) {
        res.write(frame);
      } else {
        const bytes = Buffer.from(frame, 'utf8');
        for (let offset = 0; offset < bytes.length; offset += options.trickleBytes) {
          if (isClosed(res)) return;
          res.write(bytes.subarray(offset, offset + options.trickleBytes));
          await sleep(options.trickleDelayMs ?? 0);
        }
      }
      if (options.gate?.afterFrame === index) await options.gate.wait;
    }
    switch (options.after ?? 'end') {
      case 'end':
        res.end();
        return;
      case 'disconnect':
        // Let the frames reach the client first, then drop the connection mid-response.
        await sleep(50);
        res.socket?.destroy();
        return;
      case 'stall':
        return;
    }
  };
}

export function json(body: string, status = 200): MockHandler {
  return (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };
}

/** The scaled stand-in for SafeHttpClient's 10 s default timeout in these tests. */
export const SCALED_CLIENT_TIMEOUT_MS = 250;

export function loopbackClient(origin: string): SafeHttpClient {
  return new SafeHttpClient({
    allowedOrigins: new OriginSet([origin]),
    loopbackOnly: true,
    timeoutMs: SCALED_CLIENT_TIMEOUT_MS,
  });
}
