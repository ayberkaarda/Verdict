import { describe, expect, it } from 'vitest';
import { TestSpecSchema } from '@verdict/shared';
import { buildApiGetSpecs, buildApprovalChecklist } from '../../src/openapi/factory.js';
import { OPENAPI_MAX_API_GET_SPECS } from '../../src/openapi/limits.js';
import { parseSchemaRef } from '../../src/openapi/responses.js';
import { stepsIdentity } from '../../src/orchestrator/spec-identity.js';
import { documentWith, fixtureText, jsonResponse, parseOk } from './helpers.js';

const ORIGIN = 'http://127.0.0.1:3201';

describe('buildApprovalChecklist', () => {
  it('lists method + path, pre-checks only eligible paths without parameters', async () => {
    const document = await parseOk(fixtureText('store.yaml'));
    const checklist = buildApprovalChecklist(document, ORIGIN);
    const byKey = new Map(checklist.map((entry) => [entry.key, entry]));

    expect(byKey.get('GET /api/items')).toMatchObject({ defaultChecked: true, ineligible: null });
    expect(byKey.get('GET /api/tree')).toMatchObject({ defaultChecked: true, ineligible: null });
    expect(byKey.get('GET /api/items/{id}')).toMatchObject({
      hasParameters: true,
      defaultChecked: false,
      ineligible: null,
    });
    expect(byKey.get('GET /api/search')).toMatchObject({
      hasParameters: true,
      defaultChecked: false,
    });
    expect(byKey.get('POST /api/items')).toMatchObject({
      ineligible: 'not_get',
      defaultChecked: false,
    });
    expect(byKey.get('DELETE /api/items/{id}')).toMatchObject({ ineligible: 'not_get' });
    expect(byKey.get('GET /api/secure')).toMatchObject({ ineligible: 'unsupported_parameter' });
    expect(byKey.get('GET /api/orders/{orderId}')).toMatchObject({
      ineligible: 'parameter_without_value',
    });
    expect(byKey.get('GET /api/nothing')).toMatchObject({ ineligible: 'no_documented_2xx' });
    // GET operations come first, sorted by path.
    const firstNonGet = checklist.findIndex((entry) => entry.method !== 'GET');
    expect(checklist.slice(firstNonGet).every((entry) => entry.method !== 'GET')).toBe(true);
  });
});

describe('buildApiGetSpecs', () => {
  it('emits valid api_get specs only for eligible GET operations', async () => {
    const document = await parseOk(fixtureText('store.yaml'));
    const { candidates } = buildApiGetSpecs(document, {
      origin: ORIGIN,
      approval: { kind: 'all' },
    });
    const byKey = new Map(candidates.map((c) => [c.operationKey, c]));

    expect([...byKey.keys()].sort()).toEqual([
      'GET /api/created',
      'GET /api/items',
      'GET /api/items/{id}',
      'GET /api/search',
      'GET /api/text',
      'GET /api/tree',
    ]);
    for (const candidate of candidates) {
      expect(TestSpecSchema.parse(candidate.spec)).toEqual(candidate.spec);
      expect(candidate.spec.origin).toBe('openapi');
      expect(candidate.spec.category).toBe('api');
      expect(candidate.spec.steps).toHaveLength(1);
      expect(candidate.spec.steps[0]?.action).toBe('api_get');
      expect(candidate.origin).toBe(ORIGIN);
    }
    expect(byKey.get('GET /api/items/{id}')?.spec.steps[0]).toEqual({
      action: 'api_get',
      path: '/api/items/7',
      expectStatus: 200,
      schemaRef: `${ORIGIN}#/paths/~1api~1items~1{id}/get/responses/200`,
    });
    expect(byKey.get('GET /api/search')?.spec.steps[0]).toMatchObject({
      path: '/api/search?q=blue+pen',
    });
    expect(byKey.get('GET /api/created')?.spec.steps[0]).toMatchObject({ expectStatus: 201 });
  });

  it('is deterministic and binds the spec to the service origin', async () => {
    const document = await parseOk(fixtureText('store.yaml'));
    const first = buildApiGetSpecs(document, { origin: ORIGIN, approval: { kind: 'all' } });
    const again = buildApiGetSpecs(await parseOk(fixtureText('store.yaml')), {
      origin: 'http://127.0.0.1:3201/',
      approval: { kind: 'all' },
    });
    expect(again.candidates.map((c) => c.spec)).toEqual(first.candidates.map((c) => c.spec));

    const other = buildApiGetSpecs(document, {
      origin: 'http://127.0.0.1:4000',
      approval: { kind: 'all' },
    });
    const a = first.candidates[0];
    const b = other.candidates[0];
    expect(a && b).toBeTruthy();
    if (a === undefined || b === undefined) return;
    expect(b.operationKey).toBe(a.operationKey);
    expect(b.spec.slug).not.toBe(a.spec.slug);
    expect(stepsIdentity(b.spec.steps)).not.toBe(stepsIdentity(a.spec.steps));
    const step = b.spec.steps[0];
    expect(step?.action === 'api_get' && parseSchemaRef(step.schemaRef ?? '')?.origin).toBe(
      'http://127.0.0.1:4000',
    );
  });

  it('ignores servers entries: specs are bound to the origin the document came from', async () => {
    const document = await parseOk(
      fixtureText('foreign-servers.yaml', { __FOREIGN__: 'https://evil.example' }),
    );
    const { candidates } = buildApiGetSpecs(document, {
      origin: ORIGIN,
      approval: { kind: 'all' },
    });
    expect(candidates).toHaveLength(1);
    expect(JSON.stringify(candidates)).not.toContain('evil.example');
    expect(candidates[0]?.spec.steps[0]).toMatchObject({ path: '/api/health' });
  });

  it('emits only approved operations for an attached service', async () => {
    const document = await parseOk(fixtureText('store.yaml'));
    const none = buildApiGetSpecs(document, {
      origin: ORIGIN,
      approval: { kind: 'approved', operations: new Set() },
    });
    expect(none.candidates).toEqual([]);
    expect(none.checklist.length).toBeGreaterThan(0);

    const some = buildApiGetSpecs(document, {
      origin: ORIGIN,
      approval: {
        kind: 'approved',
        operations: new Set(['GET /api/items/{id}', 'POST /api/items', 'GET /api/secure']),
      },
    });
    expect(some.candidates.map((c) => c.operationKey)).toEqual(['GET /api/items/{id}']);
  });

  it('caps the specs at 200 per run', async () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < OPENAPI_MAX_API_GET_SPECS + 25; i += 1) {
      paths[`/r${String(i).padStart(3, '0')}`] = { get: jsonResponse({ type: 'object' }) };
    }
    const document = await parseOk(documentWith(paths));
    const result = buildApiGetSpecs(document, { origin: ORIGIN, approval: { kind: 'all' } });
    expect(result.candidates).toHaveLength(OPENAPI_MAX_API_GET_SPECS);
    expect(result.truncated).toBe(25);
    expect(new Set(result.candidates.map((c) => c.spec.slug)).size).toBe(OPENAPI_MAX_API_GET_SPECS);
    const smaller = buildApiGetSpecs(document, {
      origin: ORIGIN,
      approval: { kind: 'all' },
      maxSpecs: 5000,
    });
    expect(smaller.candidates).toHaveLength(OPENAPI_MAX_API_GET_SPECS);
  });

  it('refuses parameter values that would escape the path', async () => {
    const document = await parseOk(
      documentWith({
        '/files/{name}': {
          get: {
            parameters: [{ name: 'name', in: 'path', required: true, example: '../admin' }],
            ...jsonResponse({ type: 'object' }),
          },
        },
        '/dots/{name}': {
          get: {
            parameters: [{ name: 'name', in: 'path', required: true, example: '..' }],
            ...jsonResponse({ type: 'object' }),
          },
        },
        '//evil.example/x': { get: jsonResponse({ type: 'object' }) },
      }),
    );
    const result = buildApiGetSpecs(document, { origin: ORIGIN, approval: { kind: 'all' } });
    expect(result.candidates.map((c) => c.spec.steps[0])).toEqual([
      expect.objectContaining({ path: '/files/..%2Fadmin' }),
    ]);
    const byKey = new Map(result.checklist.map((entry) => [entry.key, entry]));
    expect(byKey.get('GET /dots/{name}')?.ineligible).toBe('invalid_path');
    expect(byKey.get('GET //evil.example/x')?.ineligible).toBe('invalid_path');
  });

  it('rejects operation paths that URL parsing would normalize to another path', async () => {
    const document = await parseOk(documentWith({
      '/public/../admin': { get: jsonResponse({}) },
      '/public/%2e%2e/admin': { get: jsonResponse({}) },
    }));
    const result = buildApiGetSpecs(document, { origin: ORIGIN, approval: { kind: 'all' } });
    expect(result.candidates).toEqual([]);
    expect(result.checklist.map((entry) => entry.ineligible)).toEqual(['invalid_path', 'invalid_path']);
  });

  it('handles Swagger 2.0 documents', async () => {
    const document = await parseOk(fixtureText('swagger2.json'));
    const { candidates } = buildApiGetSpecs(document, {
      origin: ORIGIN,
      approval: { kind: 'all' },
    });
    expect(candidates.map((c) => c.spec.steps[0])).toEqual([
      expect.objectContaining({ path: '/api/legacy/abc', expectStatus: 200 }),
    ]);
  });
});
