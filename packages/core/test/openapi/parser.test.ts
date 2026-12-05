import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OPENAPI_MAX_DOCUMENT_BYTES, OPENAPI_MAX_OPERATIONS } from '../../src/openapi/limits.js';
import { parseOpenApi } from '../../src/openapi/parser.js';
import { startServer, type TestServer } from '../network/servers.js';
import { documentWith, fixtureText, parseOk } from './helpers.js';

// SPEC §9.4 parsing limits: external $ref resolution off (neither files nor URLs are read), size
// and operation caps, and a bounded walk of the parsed tree.

let counting: TestServer;
let sentinelDir: string;
let sentinelFile: string;

beforeAll(async () => {
  counting = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"type":"string"}');
  });
  // A sentinel outside the workspace. If it were resolved, the schema would become
  // `{ type: 'string' }` and the `$ref` would disappear from the parsed document.
  sentinelDir = mkdtempSync(path.join(tmpdir(), 'verdict-openapi-sentinel-'));
  sentinelFile = path.join(sentinelDir, 'outside-sentinel.json');
  writeFileSync(sentinelFile, '{"type":"string","x-sentinel":true}');
});

afterAll(async () => {
  await counting.close();
  rmSync(sentinelDir, { recursive: true, force: true });
});

function externalRefsDocument(fileRef: string): string {
  return fixtureText('external-refs.json', { __FILE_REF__: fileRef, __URL_REF__: counting.origin });
}

describe('parseOpenApi: external references', () => {
  it.each([
    ['an absolute path', (): string => sentinelFile.replaceAll('\\', '/')],
    ['a file URL', (): string => pathToFileURL(sentinelFile).href],
  ])(
    'parses a document whose $refs point at %s and a URL without fetching either',
    async (_label, ref) => {
      const fileRef = ref();
      const document = await parseOk(externalRefsDocument(fileRef));

      expect(counting.requests).toHaveLength(0);
      expect(document.externalRefs).toEqual(
        expect.arrayContaining([
          fileRef,
          '../../../../outside-sentinel.json',
          `${counting.origin}/schema.json`,
          `${counting.origin}/extra.json`,
          `${counting.origin}/parameters.json#/id`,
        ]),
      );
      // The references are left in place, never replaced by the sentinel's content.
      const serialised = JSON.stringify(document.root);
      expect(serialised).not.toContain('x-sentinel');
      expect(serialised).toContain(JSON.stringify(fileRef));
      expect(document.operations.map((op) => op.path)).toEqual([
        '/api/file-ref',
        '/api/relative-ref',
        '/api/url-ref',
        '/api/mixed',
      ]);
      // A parameter behind a URL reference is reported as unresolved, not fetched.
      const urlRef = document.operations.find((op) => op.path === '/api/url-ref');
      expect(urlRef?.parameters).toBeNull();
      expect(urlRef?.parameterIssue).toMatch(/External \$ref/);
    },
  );

  it('parses the same document as YAML without fetching anything', async () => {
    const json = JSON.parse(externalRefsDocument(sentinelFile.replaceAll('\\', '/'))) as unknown;
    const yamlish = `# yaml\n${JSON.stringify(json, null, 2)}`;
    const document = await parseOk(yamlish);
    expect(document.operations).toHaveLength(4);
    expect(counting.requests).toHaveLength(0);
  });
});

describe('parseOpenApi: documents', () => {
  it('terminates the parser worker when parsing is aborted', async () => {
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    try {
      const controller = new AbortController();
      const reason = new Error('parsing aborted');
      const parsed = parseOpenApi(fixtureText('store.yaml'), controller.signal);
      controller.abort(reason);

      await expect(parsed).rejects.toBe(reason);
      expect(terminate).toHaveBeenCalledTimes(1);
    } finally {
      terminate.mockRestore();
    }
  });

  it('reads OpenAPI 3 YAML with path-level parameters, $ref parameters and examples', async () => {
    const document = await parseOk(fixtureText('store.yaml'));
    expect(document.flavor).toBe('openapi3');
    const keys = document.operations.map((op) => `${op.method} ${op.path}`);
    expect(keys).toContain('get /api/items/{id}');
    expect(keys).toContain('delete /api/items/{id}');
    expect(keys).toContain('post /api/items');
    const getItem = document.operations.find(
      (op) => op.method === 'get' && op.path === '/api/items/{id}',
    );
    expect(getItem?.parameters).toEqual([{ name: 'id', in: 'path', required: true, value: 7 }]);
    const search = document.operations.find((op) => op.path === '/api/search');
    expect(search?.parameters).toEqual([
      { name: 'q', in: 'query', required: true, value: 'blue pen' },
    ]);
  });

  it('reads Swagger 2.0 and notes that host/basePath are ignored', async () => {
    const document = await parseOk(fixtureText('swagger2.json'));
    expect(document.flavor).toBe('swagger2');
    expect(document.serversIgnored).toBe(true);
    expect(document.operations[0]?.parameters).toEqual([
      { name: 'code', in: 'path', required: true, value: 'abc' },
    ]);
  });

  it('rejects text that is not an OpenAPI document', async () => {
    const notOpenApi = await parseOpenApi('{"hello":"world"}');
    expect(notOpenApi).toMatchObject({ ok: false });
    const broken = await parseOpenApi('{"openapi": ');
    expect(broken).toMatchObject({ ok: false });
    const array = await parseOpenApi('[1,2,3]');
    expect(array).toMatchObject({ ok: false, code: 'not_openapi' });
  });
});

describe('parseOpenApi: limits', () => {
  it('rejects a document larger than 5 MB before parsing it', async () => {
    const filler = 'x'.repeat(OPENAPI_MAX_DOCUMENT_BYTES);
    const text = documentWith({}, { info: { title: filler, version: '1' } });
    expect(Buffer.byteLength(text)).toBeGreaterThan(OPENAPI_MAX_DOCUMENT_BYTES);
    const result = await parseOpenApi(text);
    expect(result).toMatchObject({ ok: false, code: 'too_large' });
    const bytes = await parseOpenApi(Buffer.from(text));
    expect(bytes).toMatchObject({ ok: false, code: 'too_large' });
  });

  it('accepts 2 000 operations and rejects 2 001', async () => {
    const paths = (count: number): Record<string, unknown> => {
      const result: Record<string, unknown> = {};
      for (let i = 0; i < count; i += 1) {
        result[`/p${String(i)}`] = { get: { responses: { '200': { description: 'ok' } } } };
      }
      return result;
    };
    const atLimit = await parseOpenApi(documentWith(paths(OPENAPI_MAX_OPERATIONS)));
    expect(atLimit.ok && atLimit.document.operations.length).toBe(OPENAPI_MAX_OPERATIONS);
    const over = await parseOpenApi(documentWith(paths(OPENAPI_MAX_OPERATIONS + 1)));
    expect(over).toMatchObject({ ok: false, code: 'too_many_operations' });
  });

  it('counts every method of a path toward the operation cap', async () => {
    const paths: Record<string, unknown> = {};
    const op = { responses: { '200': { description: 'ok' } } };
    for (let i = 0; i < 501; i += 1) {
      paths[`/p${String(i)}`] = { get: op, post: op, put: op, delete: op };
    }
    const result = await parseOpenApi(documentWith(paths));
    expect(result).toMatchObject({ ok: false, code: 'too_many_operations' });
  });

  it('rejects a YAML alias bomb instead of walking its expansion', async () => {
    const lines = ['openapi: 3.0.3', 'info: {title: bomb, version: "1"}', 'paths: {}', 'x-bomb:'];
    lines.push('  a0: &a0 [x, x, x, x, x, x, x, x, x, x]');
    for (let i = 1; i <= 9; i += 1) {
      const prev = `*a${String(i - 1)}`;
      lines.push(`  a${String(i)}: &a${String(i)} [${Array(10).fill(prev).join(', ')}]`);
    }
    const started = Date.now();
    const result = await parseOpenApi(lines.join('\n'));
    expect(result).toMatchObject({ ok: false, code: 'too_complex' });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);

  it('rejects absurd nesting', async () => {
    const deep = `${'['.repeat(5000)}${']'.repeat(5000)}`;
    const result = await parseOpenApi(
      `{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{},"x":${deep}}`,
    );
    expect(result).toMatchObject({ ok: false, code: 'too_complex' });
  });

  it('ignores servers: the parsed document only notes that it had them', async () => {
    const document = await parseOk(
      fixtureText('foreign-servers.yaml', { __FOREIGN__: 'https://evil.example' }),
    );
    expect(document.serversIgnored).toBe(true);
    expect(document.operations).toHaveLength(1);
  });
});
