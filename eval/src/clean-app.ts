import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Clean app</title></head>' +
  '<body><main><h1>Clean app</h1><p>Nothing is wrong on this page.</p></main></body></html>';

export interface CleanApp {
  readonly url: string;
  close(): Promise<void>;
}

/** A tiny app without defects (loopback only), for scenarios that need a clean run. */
export async function startCleanApp(): Promise<CleanApp> {
  const server: Server = createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    } else {
      res.writeHead(204);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
