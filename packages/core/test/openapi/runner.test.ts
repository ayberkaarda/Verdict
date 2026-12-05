import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestSpec } from '@verdict/shared';
import { OriginSet } from '../../src/network/origin-set.js';
import { SafeHttpClient } from '../../src/network/safe-http-client.js';
import {
  buildApiGetSpecs,
  type ApiGetCandidate,
  type OpenApiApprovalMode,
} from '../../src/openapi/factory.js';
import { runApiGetSpec, type ApiGetRunContext } from '../../src/openapi/runner.js';
import type { ParsedOpenApi } from '../../src/openapi/types.js';
import { startServer, type TestServer } from '../network/servers.js';
import { documentWith, jsonResponse, parseOk } from './helpers.js';

// SPEC §9.4 execution: documented 2xx + ajv body validation, origin and approval re-checked
// before every execution, servers ignored, body capped, validation bounded.

let api: TestServer;
let foreign: TestServer;
let counting: TestServer;
const clients: SafeHttpClient[] = [];

function apiDocument(): string {
  const item = { $ref: '#/components/schemas/Item' };
  const json = (schema: unknown): unknown => ({
    responses: { '200': { description: 'ok', content: { 'application/json': { schema } } } },
  });
  return JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'fixture', version: '1' },
    servers: [{ url: foreign.origin }],
    paths: {
      '/api/health': {
        get: json({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }),
      },
      '/api/items': {
        get: json({ type: 'array', items: item }),
        post: { responses: { '201': { description: 'created' } } },
      },
      '/api/items/{id}': {
        get: {
          parameters: [{ name: 'id', in: 'path', required: true, example: 1 }],
          ...(json(item) as object),
        },
        delete: { responses: { '204': { description: 'gone' } } },
      },
      '/api/catalog': {
        get: json({ type: 'array', items: { $ref: '#/components/schemas/Entry' } }),
      },
      '/api/status-mismatch': { get: json({ type: 'object' }) },
      '/api/not-json': { get: json({ type: 'object' }) },
      '/api/big': { get: json({ type: 'string' }) },
      '/api/redos': { get: json({ type: 'string', pattern: '^(a+)+$' }) },
      '/api/external': {
        get: json({
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer' }, more: { $ref: `${counting.origin}/more.json` } },
        }),
      },
      '/api/no-schema': { get: { responses: { '200': { description: 'ok' } } } },
    },
    components: {
      schemas: {
        Item: {
          type: 'object',
          required: ['id', 'name'],
          properties: { id: { type: 'integer' }, name: { type: 'string' } },
        },
        Entry: {
          type: 'object',
          required: ['sku', 'price'],
          properties: { sku: { type: 'string' }, price: { type: 'number' } },
        },
      },
    },
  });
}

beforeAll(async () => {
  foreign = await startServer((_req, res) => {
    res.end('{}');
  });
  counting = await startServer((_req, res) => {
    res.end('{"type":"string"}');
  });
  api = await startServer((req, res) => {
    if (req.url === '/api/redirect') {
      res.writeHead(302, { location: '/api/health' });
      res.end();
      return;
    }
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    const routes: Record<string, [number, unknown]> = {
      '/api/health': [200, { ok: true }],
      '/api/items': [200, [{ id: 1, name: 'Notebook' }]],
      '/api/items/1': [200, { id: 1, name: 'Notebook' }],
      // Seeded schema mismatch: price as a string.
      '/api/catalog': [200, [{ sku: 'NB-1', price: '4.50' }]],
      '/api/status-mismatch': [500, { error: 'boom' }],
      '/api/not-json': [200, '<html>'],
      '/api/big': [200, JSON.stringify('x'.repeat(2 * 1024 * 1024))],
      '/api/redos': [200, JSON.stringify(`${'a'.repeat(40)}!`)],
      '/api/external': [200, { id: 1, more: 42 }],
      '/api/no-schema': [200, 'anything'],
      '/api/multiple-success': [201, { created: true }],
      '/api/range-success': [202, { queued: true }],
      '/api/range-override': [201, { queued: true }],
    };
    const [status, body] = routes[req.url ?? ''] ?? [404, { error: 'not found' }];
    send(status, body);
  });
});

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await Promise.all([api.close(), foreign.close(), counting.close()]);
});

function clientFor(originSet: OriginSet): SafeHttpClient {
  const client = new SafeHttpClient({ allowedOrigins: originSet, loopbackOnly: true });
  clients.push(client);
  return client;
}

interface Setup {
  readonly document: ParsedOpenApi;
  readonly candidates: readonly ApiGetCandidate[];
  readonly byKey: ReadonlyMap<string, TestSpec>;
}

async function setup(): Promise<Setup> {
  const document = await parseOk(apiDocument());
  const { candidates } = buildApiGetSpecs(document, {
    origin: api.origin,
    approval: { kind: 'all' },
  });
  return {
    document,
    candidates,
    byKey: new Map(candidates.map((c) => [c.operationKey, c.spec])),
  };
}

function context(
  document: ParsedOpenApi | null,
  approval: OpenApiApprovalMode | (() => OpenApiApprovalMode),
  origins: readonly string[] = [api.origin],
): ApiGetRunContext {
  const originSet = new OriginSet(origins);
  return {
    originSet,
    client: clientFor(originSet),
    approvalFor: typeof approval === 'function' ? approval : () => approval,
    documentFor: (origin) => (origin === api.origin ? document : null),
    validationTimeoutMs: 400,
  };
}

function specFor(s: Setup, key: string): TestSpec {
  const spec = s.byKey.get(key);
  if (spec === undefined) throw new Error(`no spec for ${key}`);
  return spec;
}

function requestsSince(server: TestServer, mark: number): string[] {
  return server.requests.slice(mark).map((r) => `${r.method} ${r.url}`);
}

const signal = (): AbortSignal => new AbortController().signal;

describe('runApiGetSpec: managed launch of a trusted workspace', () => {
  it('covers every eligible GET operation and reports the seeded schema mismatch', async () => {
    const s = await setup();
    const ctx = context(s.document, { kind: 'all' });
    const mark = api.requests.length;
    const results = new Map<string, Awaited<ReturnType<typeof runApiGetSpec>>>();
    for (const candidate of s.candidates) {
      results.set(candidate.operationKey, await runApiGetSpec(candidate.spec, ctx, signal()));
    }

    expect(results.get('GET /api/health')).toMatchObject({
      status: 'passed',
      validation: 'validated',
    });
    expect(results.get('GET /api/items')).toMatchObject({ status: 'passed', httpStatus: 200 });
    expect(results.get('GET /api/items/{id}')).toMatchObject({ status: 'passed' });
    expect(results.get('GET /api/no-schema')).toMatchObject({
      status: 'passed',
      validation: 'no_schema',
    });
    const catalog = results.get('GET /api/catalog');
    expect(catalog).toMatchObject({
      status: 'failed',
      failedStepIndex: 0,
      validation: 'validated',
    });
    expect(catalog?.errorMessage).toMatch(/documented schema at \/0\/price: must be number/);
    expect(catalog?.actionHistory.map((e) => [e.phase, e.ok])).toEqual([
      ['before', null],
      ['after', false],
    ]);
    expect(results.get('GET /api/status-mismatch')).toMatchObject({
      status: 'failed',
      errorMessage: 'Expected HTTP 200, got 500',
    });
    expect(results.get('GET /api/not-json')).toMatchObject({
      status: 'failed',
      errorMessage: 'Response body is not valid JSON',
    });

    // Only GET was ever sent; POST and DELETE operations have no spec at all.
    const sent = requestsSince(api, mark);
    expect(sent.every((line) => line.startsWith('GET '))).toBe(true);
    expect(sent).toContain('GET /api/items/1');
    // The document's `servers` entry points at another origin; it never received anything.
    expect(foreign.requests).toHaveLength(0);
  }, 30_000);

  it('reads the body only up to 1 MB', async () => {
    const s = await setup();
    const result = await runApiGetSpec(
      specFor(s, 'GET /api/big'),
      context(s.document, { kind: 'all' }),
      signal(),
    );
    expect(result).toMatchObject({ status: 'skipped', skipReason: 'response_too_large' });
  });

  it('bounds schema compilation plus validation (catastrophic pattern)', async () => {
    const s = await setup();
    const started = Date.now();
    const result = await runApiGetSpec(
      specFor(s, 'GET /api/redos'),
      context(s.document, { kind: 'all' }),
      signal(),
    );
    expect(result).toMatchObject({ status: 'skipped', skipReason: 'validation_timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);

  it('never fetches an external $ref inside a response schema', async () => {
    const s = await setup();
    const result = await runApiGetSpec(
      specFor(s, 'GET /api/external'),
      context(s.document, { kind: 'all' }),
      signal(),
    );
    expect(result).toMatchObject({ status: 'skipped', validation: 'not_validated' });
    expect(result.unresolvedRefs).toEqual([`${counting.origin}/more.json`]);
    expect(counting.requests).toHaveLength(0);
  });

  it('marks unresolved response and internal schema references as not validated', async () => {
    const document = await parseOk(
      documentWith({
        '/api/health': {
          get: { responses: { '200': { $ref: `${counting.origin}/response.json` } } },
        },
        '/api/items': { get: jsonResponse({ $ref: '#/components/schemas/Missing' }) },
      }),
    );
    const ctx = context(document, { kind: 'all' });
    const { candidates } = buildApiGetSpecs(document, {
      origin: api.origin,
      approval: { kind: 'all' },
    });
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      const result = await runApiGetSpec(candidate.spec, ctx, signal());
      expect(result).toMatchObject({
        status: 'skipped',
        skipReason: 'schema_error',
        validation: 'not_validated',
      });
      expect(result.errorMessage).toBeTruthy();
    }
    expect(counting.requests).toHaveLength(0);
  });

  it('matches documented success codes and validates the schema for the actual status', async () => {
    const created = { type: 'object', required: ['created'] };
    const queued = { type: 'object', required: ['queued'] };
    const document = await parseOk(
      documentWith({
        '/api/multiple-success': {
          get: { responses: { ...jsonResponse(queued).responses, ...jsonResponse(created, '201').responses } },
        },
        '/api/range-success': { get: jsonResponse(queued, '2XX') },
        '/api/range-override': {
          get: { responses: { ...jsonResponse(queued, '2XX').responses, ...jsonResponse(created, '201').responses } },
        },
      }),
    );
    const { candidates } = buildApiGetSpecs(document, {
      origin: api.origin,
      approval: { kind: 'all' },
    });
    expect(candidates).toHaveLength(3);
    const ctx = context(document, { kind: 'all' });
    const results = new Map<string, Awaited<ReturnType<typeof runApiGetSpec>>>();
    for (const candidate of candidates) {
      results.set(candidate.operationKey, await runApiGetSpec(candidate.spec, ctx, signal()));
    }
    expect(results.get('GET /api/multiple-success')).toMatchObject({
      status: 'passed', httpStatus: 201, validation: 'validated',
    });
    expect(results.get('GET /api/range-success')).toMatchObject({
      status: 'passed', httpStatus: 202, validation: 'validated',
    });
    expect(results.get('GET /api/range-override')).toMatchObject({
      status: 'failed', httpStatus: 201, validation: 'validated',
      errorMessage: expect.stringContaining('created') as unknown,
    });
  });
});

describe('runApiGetSpec: guards re-checked before every execution', () => {
  it('returns the redirect status without contacting the unapproved operation', async () => {
    const document = await parseOk(documentWith({ '/api/redirect': { get: jsonResponse({}) } }));
    const approval = { kind: 'approved', operations: new Set(['GET /api/redirect']) } as const;
    const candidate = buildApiGetSpecs(document, { origin: api.origin, approval }).candidates[0];
    if (candidate === undefined) throw new Error('no redirect spec');
    const mark = api.requests.length;
    const result = await runApiGetSpec(candidate.spec, context(document, approval), signal());
    expect(result).toMatchObject({ status: 'failed', httpStatus: 302 });
    expect(requestsSince(api, mark)).toEqual(['GET /api/redirect']);
  });

  it('refuses kept paths that disagree with the approved operation or its current examples', async () => {
    const s = await setup();
    const spec = specFor(s, 'GET /api/items/{id}');
    const step = spec.steps[0];
    if (step?.action !== 'api_get') throw new Error('no api_get step');
    const approval = { kind: 'approved', operations: new Set(['GET /api/items/{id}']) } as const;
    const mark = api.requests.length;
    for (const path of ['/api/health', '/api/items/2', '/api/items/1?extra=true']) {
      const result = await runApiGetSpec(
        { ...spec, steps: [{ ...step, path }] },
        context(s.document, approval),
        signal(),
      );
      expect(result).toMatchObject({ status: 'skipped', skipReason: 'invalid_spec' });
    }
    const revised = await parseOk(apiDocument().replace('"example":1', '"example":2'));
    expect(await runApiGetSpec(spec, context(revised, approval), signal())).toMatchObject({
      status: 'skipped',
      skipReason: 'invalid_spec',
    });
    expect(requestsSince(api, mark)).toEqual([]);
  });
  it('runs nothing for an attached service before the operation set is approved', async () => {
    const s = await setup();
    const ctx = context(s.document, { kind: 'approved', operations: new Set() });
    const mark = api.requests.length;
    for (const candidate of s.candidates) {
      const result = await runApiGetSpec(candidate.spec, ctx, signal());
      expect(result).toMatchObject({ status: 'skipped', skipReason: 'operation_not_approved' });
    }
    expect(requestsSince(api, mark)).toEqual([]);
  });

  it('skips a kept spec once its operation approval is withdrawn', async () => {
    const s = await setup();
    let approved = new Set(['GET /api/items/{id}']);
    const ctx = context(s.document, () => ({ kind: 'approved', operations: approved }));
    const spec = specFor(s, 'GET /api/items/{id}');

    expect(await runApiGetSpec(spec, ctx, signal())).toMatchObject({ status: 'passed' });
    approved = new Set();
    const mark = api.requests.length;
    const retry = await runApiGetSpec(spec, ctx, signal());
    expect(retry).toMatchObject({
      status: 'skipped',
      skipReason: 'operation_not_approved',
      operationKey: 'GET /api/items/{id}',
    });
    expect(requestsSince(api, mark)).toEqual([]);
  });

  it("skips a kept spec when the next run's OriginSet no longer contains its origin", async () => {
    const s = await setup();
    const spec = specFor(s, 'GET /api/health');
    const ctx = context(s.document, { kind: 'all' }, ['http://127.0.0.1:1']);
    const mark = api.requests.length;
    const result = await runApiGetSpec(spec, ctx, signal());
    expect(result).toMatchObject({
      status: 'skipped',
      skipReason: 'origin_not_allowed',
      origin: api.origin,
    });
    expect(requestsSince(api, mark)).toEqual([]);
  });

  it('skips when the document is gone or no longer documents the operation', async () => {
    const s = await setup();
    const spec = specFor(s, 'GET /api/health');
    expect(await runApiGetSpec(spec, context(null, { kind: 'all' }), signal())).toMatchObject({
      status: 'skipped',
      skipReason: 'document_unavailable',
    });
    const smaller = await parseOk(
      JSON.stringify({ openapi: '3.0.3', info: { title: 't', version: '1' }, paths: {} }),
    );
    expect(await runApiGetSpec(spec, context(smaller, { kind: 'all' }), signal())).toMatchObject({
      status: 'skipped',
      skipReason: 'operation_missing',
    });
  });

  it('refuses specs that are not factory api_get specs', async () => {
    const s = await setup();
    const spec = specFor(s, 'GET /api/health');
    const forged: TestSpec = {
      ...spec,
      steps: [{ action: 'api_get', path: '/api/health', expectStatus: 200 }],
    };
    expect(
      await runApiGetSpec(forged, context(s.document, { kind: 'all' }), signal()),
    ).toMatchObject({
      status: 'skipped',
      skipReason: 'invalid_spec',
    });
    const elsewhere: TestSpec = {
      ...spec,
      steps: [
        {
          action: 'api_get',
          path: '/api/health',
          expectStatus: 200,
          schemaRef: `${foreign.origin}#/paths/~1api~1health/get/responses/200`,
        },
      ],
    };
    const mark = foreign.requests.length;
    expect(
      await runApiGetSpec(elsewhere, context(s.document, { kind: 'all' }), signal()),
    ).toMatchObject({ status: 'skipped', skipReason: 'origin_not_allowed' });
    expect(foreign.requests.length).toBe(mark);
  });

  it('reports cancellation without sending a request', async () => {
    const s = await setup();
    const controller = new AbortController();
    controller.abort();
    const mark = api.requests.length;
    const result = await runApiGetSpec(
      specFor(s, 'GET /api/health'),
      context(s.document, { kind: 'all' }),
      controller.signal,
    );
    expect(result).toMatchObject({ status: 'skipped', cancelled: true });
    expect(requestsSince(api, mark)).toEqual([]);
  });
});
