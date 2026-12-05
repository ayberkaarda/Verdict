import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OriginSet } from '../../src/network/origin-set.js';
import { SafeHttpClient } from '../../src/network/safe-http-client.js';
import { buildApiGetSpecs } from '../../src/openapi/factory.js';
import { locateOpenApi } from '../../src/openapi/locator.js';
import { parseOpenApi } from '../../src/openapi/parser.js';
import { runApiGetSpec } from '../../src/openapi/runner.js';

// Phase 4 acceptance against the vite-express fixture's API (managed, trusted): the document is
// found at /openapi.json, its GET endpoints are covered, the seeded schema mismatch on
// /api/catalog is reported, and the POST operation is never called. Runs only when the fixture is
// installed and built (the StackMapper fixture test builds it); otherwise it is skipped.

const apiDir = fileURLToPath(new URL('../../../../fixtures/vite-express/api', import.meta.url));
const serverTs = path.join(apiDir, 'src', 'server.ts');
const serverJs = path.join(apiDir, 'dist', 'server.js');

const built =
  existsSync(path.join(apiDir, 'node_modules', 'express')) &&
  existsSync(serverJs) &&
  statSync(serverJs).mtimeMs >= statSync(serverTs).mtimeMs;
if (!built) console.warn('Skipping the vite-express OpenAPI test: the fixture API is not built');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

let child: ChildProcess | null = null;
let origin = '';
const output: string[] = [];

describe.skipIf(!built)('vite-express fixture API', () => {
  beforeAll(async () => {
    const port = await freePort();
    origin = `http://127.0.0.1:${String(port)}`;
    const started = spawn(process.execPath, [serverJs], {
      cwd: apiDir,
      env: { ...process.env, API_PORT: String(port), NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = started;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`fixture api did not start: ${output.join('')}`));
      }, 15_000);
      const onData = (chunk: Buffer): void => {
        output.push(chunk.toString('utf8'));
        if (output.join('').includes('api listening')) {
          clearTimeout(timer);
          resolve();
        }
      };
      started.stdout.on('data', onData);
      started.stderr.on('data', onData);
      started.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`fixture api exited with ${String(code)}: ${output.join('')}`));
      });
    });
  }, 30_000);

  afterAll(() => {
    child?.kill();
    child = null;
  });

  it('covers the GET endpoints and reports the seeded schema mismatch', async () => {
    const originSet = new OriginSet([origin]);
    const client = new SafeHttpClient({ allowedOrigins: originSet, loopbackOnly: true });
    try {
      const located = await locateOpenApi({ client, originSet, serviceOrigins: [origin] });
      expect(located.documents.map((d) => d.source)).toEqual([
        { kind: 'service', origin, path: '/openapi.json' },
      ]);
      const parsed = await parseOpenApi(located.documents[0]?.text ?? '');
      if (!parsed.ok) throw new Error(parsed.message);
      expect(parsed.document.serversIgnored).toBe(true);

      const { candidates, checklist } = buildApiGetSpecs(parsed.document, {
        origin,
        approval: { kind: 'all' },
      });
      expect(checklist.find((e) => e.key === 'POST /api/items')?.ineligible).toBe('not_get');
      const ctx = {
        originSet,
        client,
        approvalFor: () => ({ kind: 'all' }) as const,
        documentFor: () => parsed.document,
      };
      const statuses: Record<string, string> = {};
      let mismatch: string | null = null;
      for (const candidate of candidates) {
        const result = await runApiGetSpec(candidate.spec, ctx, new AbortController().signal);
        statuses[candidate.operationKey] = result.status;
        if (candidate.operationKey === 'GET /api/catalog') mismatch = result.errorMessage;
      }
      expect(statuses).toEqual({
        'GET /api/catalog': 'failed',
        'GET /api/health': 'passed',
        'GET /api/items': 'passed',
        'GET /api/items/{id}': 'passed',
      });
      expect(mismatch).toMatch(/\/0\/price: must be number/);
    } finally {
      await client.close();
    }
  }, 30_000);
});
