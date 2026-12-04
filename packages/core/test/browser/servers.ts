import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

// Small HTML servers on ephemeral loopback ports for the browser-stage tests.

export interface TestServer {
  /** `http://127.0.0.1:<port>` */
  readonly origin: string;
  /** Request paths seen, in order. */
  readonly paths: string[];
  close(): Promise<void>;
}

export type Routes = Readonly<Record<string, (req: IncomingMessage, res: ServerResponse) => void>>;

export async function startServer(routes: Routes): Promise<TestServer> {
  const paths: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const path = req.url ?? '/';
    paths.push(path);
    const route = routes[path.split('?')[0] ?? '/'];
    if (route) route(req, res);
    else html(res, '<title>Missing</title><main><h1>Not found</h1></main>', 404);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    paths,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** A well-formed page around `body`, so only seeded defects show up in axe. */
export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
}

export function html(res: ServerResponse, body: string, status = 200): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

/** A port with nothing listening on it (bound once, then released). */
export async function closedPortOrigin(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  return `http://127.0.0.1:${String(port)}`;
}
