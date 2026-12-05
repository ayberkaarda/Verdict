import express from 'express';
import type { NextFunction, Request, Response } from 'express';

const port = Number(process.env.API_PORT ?? 3201);
const app = express();

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/items', (_req, res) => {
  res.json([
    { id: 1, name: 'Notebook' },
    { id: 2, name: 'Pen' },
  ]);
});

function loadReport(): never {
  // SEEDED server_error (logged): throws, error handler logs the stack to stderr
  throw new Error('report generation failed');
}

app.get('/api/report', (_req, res) => {
  res.json(loadReport());
});

app.get('/api/stats', (_req, res) => {
  // SEEDED server_error (silent): answers 500 without logging anything
  res.status(500).json({ error: 'stats unavailable' });
});

// OpenAPI smoke (Verdict SPEC §9.4): the document lists a few GET operations and one POST that
// must never be called. The catalog endpoint is a seeded schema mismatch.
const catalog = [
  { sku: 'NB-1', title: 'Notebook', price: 4.5 },
  { sku: 'PN-2', title: 'Pen', price: 1.2 },
];

const openApiDocument = {
  openapi: '3.0.3',
  info: { title: 'Fixture API', version: '1.0.0' },
  // Ignored by Verdict: requests always go to the origin that served this document.
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/api/health': {
      get: {
        operationId: 'getHealth',
        responses: {
          '200': {
            description: 'Service health',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ok'],
                  properties: { ok: { type: 'boolean' } },
                },
              },
            },
          },
        },
      },
    },
    '/api/items': {
      get: {
        operationId: 'listItems',
        responses: {
          '200': {
            description: 'All items',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Item' } },
              },
            },
          },
        },
      },
      post: {
        operationId: 'createItem',
        responses: { '201': { description: 'Created' } },
      },
    },
    '/api/items/{id}': {
      get: {
        operationId: 'getItem',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
        ],
        responses: {
          '200': {
            description: 'One item',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
          },
          '404': { description: 'No such item' },
        },
      },
    },
    '/api/catalog': {
      get: {
        operationId: 'listCatalog',
        responses: {
          '200': {
            description: 'Catalog entries',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/CatalogEntry' } },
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
        required: ['id', 'name'],
        properties: { id: { type: 'integer' }, name: { type: 'string' } },
      },
      CatalogEntry: {
        type: 'object',
        required: ['sku', 'title', 'price'],
        properties: {
          sku: { type: 'string' },
          title: { type: 'string' },
          price: { type: 'number' },
        },
      },
    },
  },
};

app.get('/openapi.json', (_req, res) => {
  res.json(openApiDocument);
});

app.get('/api/items/:id', (req, res) => {
  const id = Number(req.params.id);
  const names: Record<number, string> = { 1: 'Notebook', 2: 'Pen' };
  const name = names[id];
  if (name === undefined) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ id, name });
});

app.get('/api/catalog', (_req, res) => {
  // SEEDED schema_mismatch: the document promises a numeric price, the response sends a string
  res.json(catalog.map((entry) => ({ ...entry, price: entry.price.toFixed(2) })));
});

app.post('/api/items', (_req, res) => {
  res.status(201).json({ id: 3, name: 'Created' });
});

app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
  console.error(`Unhandled error on ${req.method} ${req.path}\n${stack}`);
  res.status(500).json({ error: 'internal server error' });
});

app.listen(port, '127.0.0.1', () => {
  console.log(`api listening on http://127.0.0.1:${port}`);
});
