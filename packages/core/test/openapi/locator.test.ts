import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../../src/db/database.js';
import { projects } from '../../src/db/schema.js';
import { OriginSet } from '../../src/network/origin-set.js';
import { SafeHttpClient } from '../../src/network/safe-http-client.js';
import { OpenApiApprovalStore } from '../../src/openapi/approval-store.js';
import { buildApiGetSpecs } from '../../src/openapi/factory.js';
import { OPENAPI_MAX_DOCUMENT_BYTES } from '../../src/openapi/limits.js';
import {
  findWorkspaceOpenApiFiles,
  locateOpenApi,
  locateServiceOpenApi,
  locateWorkspaceOpenApi,
} from '../../src/openapi/locator.js';
import { parseOpenApi } from '../../src/openapi/parser.js';
import { runApiGetSpec } from '../../src/openapi/runner.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import { startServer, type TestServer } from '../network/servers.js';
import { fixtureText } from './helpers.js';

let workspace: string;
let service: TestServer;
let other: TestServer;
const clients: SafeHttpClient[] = [];

beforeAll(async () => {
  workspace = mkdtempSync(path.join(tmpdir(), 'verdict-openapi-ws-'));
  mkdirSync(path.join(workspace, 'api', 'docs'), { recursive: true });
  mkdirSync(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(path.join(workspace, '.git'), { recursive: true });
  writeFileSync(path.join(workspace, 'openapi.yaml'), fixtureText('store.yaml'));
  writeFileSync(path.join(workspace, 'api', 'docs', 'swagger.json'), fixtureText('swagger2.json'));
  writeFileSync(path.join(workspace, 'node_modules', 'pkg', 'openapi.json'), '{}');
  writeFileSync(path.join(workspace, '.git', 'openapi.json'), '{}');
  writeFileSync(
    path.join(workspace, 'api', 'openapi.yml'),
    'x'.repeat(OPENAPI_MAX_DOCUMENT_BYTES + 1),
  );

  const document = fixtureText('store.yaml');
  service = await startServer((req, res) => {
    if (req.url === '/openapi.json') {
      res.writeHead(200, { 'content-type': 'application/yaml' });
      res.end(document);
    } else if (req.url === '/api/items') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  other = await startServer((req, res) => {
    if (req.url === '/v3/api-docs') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(fixtureText('swagger2.json'));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
});

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await Promise.all([service.close(), other.close()]);
  rmSync(workspace, { recursive: true, force: true });
});

function clientFor(originSet: OriginSet): SafeHttpClient {
  const client = new SafeHttpClient({ allowedOrigins: originSet, loopbackOnly: true });
  clients.push(client);
  return client;
}

describe('workspace lookup through PathPolicy', () => {
  it('stops workspace discovery when a directory read is aborted', async () => {
    const paths = await PathPolicy.create(workspace);
    const readDir = paths.readDir.bind(paths);
    const controller = new AbortController();
    const reason = new Error('directory read aborted');
    const reading = vi.spyOn(paths, 'readDir').mockImplementationOnce(async (dir) => {
      const entries = await readDir(dir);
      controller.abort(reason);
      return entries;
    });
    const readBytes = vi.spyOn(paths, 'readBytes');
    const originSet = new OriginSet([]);

    await expect(
      locateOpenApi({
        paths,
        client: clientFor(originSet),
        originSet,
        serviceOrigins: [],
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(reading.mock.calls).toEqual([['.']]);
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('stops workspace discovery when a document read is aborted', async () => {
    const paths = await PathPolicy.create(workspace);
    const read = paths.readBytes.bind(paths);
    const controller = new AbortController();
    const reason = new Error('document read aborted');
    const readBytes = vi.spyOn(paths, 'readBytes').mockImplementationOnce(async (path, options) => {
      await read(path, options);
      controller.abort(reason);
      throw new Error('read interrupted');
    });

    await expect(locateWorkspaceOpenApi(paths, controller.signal)).rejects.toBe(reason);
    expect(readBytes).toHaveBeenCalledTimes(1);
  });

  it('finds documents by name, skipping dependency and hidden folders', async () => {
    const paths = await PathPolicy.create(workspace);
    expect(await findWorkspaceOpenApiFiles(paths)).toEqual([
      'openapi.yaml',
      'api/openapi.yml',
      'api/docs/swagger.json',
    ]);
    const located = await locateWorkspaceOpenApi(paths);
    expect(located.documents.map((d) => d.source)).toEqual([
      { kind: 'workspace', relativePath: 'openapi.yaml' },
      { kind: 'workspace', relativePath: 'api/docs/swagger.json' },
    ]);
    // The oversize file is refused by the read limit, not parsed.
    expect(located.failures.map((f) => f.source)).toEqual([
      { kind: 'workspace', relativePath: 'api/openapi.yml' },
    ]);
  });
});

describe('service lookup through SafeHttpClient', () => {
  it('does not follow a discovery redirect to an operation', async () => {
    const redirecting = await startServer((req, res) => {
      if (req.url === '/openapi.json') res.writeHead(302, { location: '/api/items' });
      else if (req.url === '/swagger.json') res.writeHead(200);
      else res.writeHead(404);
      res.end(req.url === '/swagger.json' ? fixtureText('store.yaml') : '');
    });
    const originSet = new OriginSet([redirecting.origin]);
    const client = new SafeHttpClient({ allowedOrigins: originSet, loopbackOnly: true });
    try {
      const result = await locateServiceOpenApi({ client, originSet, origin: redirecting.origin });
      expect(redirecting.requests.map((req) => req.url)).toEqual(['/openapi.json', '/swagger.json']);
      expect(result.documents[0]?.source).toMatchObject({ path: '/swagger.json' });
    } finally {
      await client.close();
      await redirecting.close();
    }
  });

  it('probes the well-known paths in order and returns the first document', async () => {
    const originSet = new OriginSet([service.origin, other.origin]);
    const client = clientFor(originSet);
    const first = await locateServiceOpenApi({ client, originSet, origin: service.origin });
    expect(first.documents.map((d) => d.source)).toEqual([
      { kind: 'service', origin: service.origin, path: '/openapi.json' },
    ]);
    const mark = other.requests.length;
    const second = await locateServiceOpenApi({ client, originSet, origin: other.origin });
    expect(second.documents.map((d) => d.source)).toEqual([
      { kind: 'service', origin: other.origin, path: '/v3/api-docs' },
    ]);
    expect(other.requests.slice(mark).map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /openapi.json',
      'GET /swagger.json',
      'GET /api-docs',
      'GET /v3/api-docs',
    ]);
  });

  it('does not contact an origin outside the OriginSet', async () => {
    const originSet = new OriginSet([service.origin]);
    const mark = other.requests.length;
    const result = await locateOpenApi({
      client: clientFor(originSet),
      originSet,
      serviceOrigins: [other.origin],
    });
    expect(result.documents).toEqual([]);
    expect(other.requests.length).toBe(mark);
  });
});

describe('attached service: fetch the document, call nothing until approved', () => {
  it('builds the checklist from the fetched document and runs only approved operations', async () => {
    const database = DatabaseService.open({ filePath: ':memory:' });
    try {
      database.db
        .insert(projects)
        .values({ id: 'p', path: '/work/p', name: 'p', fingerprint: 'f', createdAt: 1 })
        .run();
      const store = new OpenApiApprovalStore(database);
      const originSet = new OriginSet([service.origin]);
      const client = clientFor(originSet);
      const mark = service.requests.length;

      const located = await locateOpenApi({ client, originSet, serviceOrigins: [service.origin] });
      const text = located.documents[0]?.text ?? '';
      const parsed = await parseOpenApi(text);
      if (!parsed.ok) throw new Error(parsed.message);

      // Before approval: the checklist exists, no spec is built and nothing beyond the document
      // fetch was sent.
      const before = buildApiGetSpecs(parsed.document, {
        origin: service.origin,
        approval: store.modeFor('p', service.origin),
      });
      expect(before.candidates).toEqual([]);
      expect(before.checklist.find((e) => e.key === 'GET /api/items')?.defaultChecked).toBe(true);
      // Even specs built for "all" (e.g. kept from an earlier managed run) are skipped.
      const all = buildApiGetSpecs(parsed.document, {
        origin: service.origin,
        approval: { kind: 'all' },
      });
      const ctx = {
        originSet,
        client,
        approvalFor: (origin: string) => store.modeFor('p', origin),
        documentFor: () => parsed.document,
      };
      for (const candidate of all.candidates) {
        expect(
          await runApiGetSpec(candidate.spec, ctx, new AbortController().signal),
        ).toMatchObject({
          status: 'skipped',
          skipReason: 'operation_not_approved',
        });
      }
      expect(service.requests.slice(mark).map((r) => `${r.method} ${r.url}`)).toEqual([
        'GET /openapi.json',
      ]);

      // After approving the pre-checked defaults, exactly those run.
      store.set(
        'p',
        service.origin,
        before.checklist.filter((e) => e.defaultChecked).map((e) => e.key),
      );
      const after = buildApiGetSpecs(parsed.document, {
        origin: service.origin,
        approval: store.modeFor('p', service.origin),
      });
      const items = after.candidates.find((c) => c.operationKey === 'GET /api/items');
      expect(items).toBeDefined();
      if (items === undefined) return;
      expect(await runApiGetSpec(items.spec, ctx, new AbortController().signal)).toMatchObject({
        status: 'passed',
      });
      expect(after.candidates.some((c) => c.operationKey === 'GET /api/items/{id}')).toBe(false);
    } finally {
      database.close();
    }
  }, 30_000);
});
