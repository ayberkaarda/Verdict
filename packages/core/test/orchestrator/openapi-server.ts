// A small API serving an OpenAPI document, shaped like the vite-express fixture's API: GET
// /api/health, /api/items, /api/items/{id} (example 1) and /api/catalog, whose price is a string
// although the document says number (the seeded schema mismatch), one POST, and a foreign
// `servers` entry that must be ignored. Every request is recorded.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const OPENAPI_DOCUMENT = {
  openapi: '3.0.3',
  info: { title: 'demo api', version: '1.0.0' },
  servers: [{ url: 'https://api.elsewhere.example' }],
  paths: {
    '/api/health': {
      get: {
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { ok: { type: 'boolean' } },
                  required: ['ok'],
                },
              },
            },
          },
        },
      },
    },
    '/api/items': {
      get: {
        responses: {
          '200': {
            description: 'items',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Item' } },
              },
            },
          },
        },
      },
      post: { responses: { '201': { description: 'created' } } },
    },
    '/api/items/{id}': {
      get: {
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
        ],
        responses: {
          '200': {
            description: 'one item',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Item' } },
            },
          },
        },
      },
    },
    '/api/catalog': {
      get: {
        responses: {
          '200': {
            description: 'catalog',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { price: { type: 'number' } },
                  required: ['price'],
                },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Item: {
        type: 'object',
        properties: { id: { type: 'integer' }, name: { type: 'string' } },
        required: ['id', 'name'],
      },
    },
  },
};

const BODIES: Readonly<Record<string, unknown>> = {
  '/api/health': { ok: true },
  '/api/items': [{ id: 1, name: 'one' }],
  '/api/items/1': { id: 1, name: 'one' },
  // Seeded: the document says number.
  '/api/catalog': { price: '12.50' },
};

export interface ApiServer {
  readonly origin: string;
  /** `METHOD /path` of every request, in order. */
  readonly requests: string[];
  close(): Promise<void>;
}

export async function startApiServer(options: {
  readonly workspaceDocumentOnly?: boolean;
  readonly transientHealthFailure?: boolean;
} = {}): Promise<ApiServer> {
  const requests: string[] = [];
  let failHealth = options.transientHealthFailure === true;
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname;
    requests.push(`${request.method ?? 'GET'} ${path}`);
    if (request.method === 'GET' && path === '/openapi.json' && options.workspaceDocumentOnly !== true) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(OPENAPI_DOCUMENT));
      return;
    }
    if (request.method === 'GET' && path === '/api/health' && failHealth) {
      failHealth = false;
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end('{"ok":false}');
      return;
    }
    const body = request.method === 'GET' ? BODIES[path] : undefined;
    if (body !== undefined) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
      return;
    }
    response.writeHead(404, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>x</title>missing');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** Requests that called an API operation (anything but the document probes). */
export function operationCalls(server: ApiServer): string[] {
  return server.requests.filter((request) => request.includes(' /api/'));
}
