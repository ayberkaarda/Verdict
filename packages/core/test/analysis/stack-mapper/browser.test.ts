import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StackMapper, type StackMapperOptions } from '../../../src/analysis/stack-mapper.js';
import { OriginSet } from '../../../src/network/origin-set.js';
import { SafeHttpClient } from '../../../src/network/safe-http-client.js';
import { startServer, type TestServer } from '../../network/servers.js';
import {
  APP_TS,
  compileTs,
  createWorkspace,
  identity,
  positionOf,
  type TempWorkspace,
} from './helpers.js';

// Browser stacks: bundles and maps are fetched through SafeHttpClient from OriginSet origins only,
// data: maps are decoded locally, and sources outside the workspace are dropped.

interface Served {
  body: string;
  headers?: Record<string, string>;
}

let workspace: TempWorkspace;
let app: TestServer;
let foreign: TestServer;
const appFiles = new Map<string, Served>();
const foreignFiles = new Map<string, Served>();

function serve(files: Map<string, Served>) {
  return startServer((req, res) => {
    const file = files.get((req.url ?? '').split('?')[0] ?? '');
    if (file === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/javascript', ...file.headers });
    res.end(file.body);
  });
}

const compiled = compileTs(APP_TS);
const throwAt = positionOf(compiled.js, 'new Error');
const sourceThrow = positionOf(APP_TS, 'new Error');

function mapper(overrides: Partial<StackMapperOptions> = {}): StackMapper {
  const origins = new OriginSet([app.origin]);
  return new StackMapper({
    pathPolicy: workspace.policy,
    origins,
    http: new SafeHttpClient({ allowedOrigins: origins, loopbackOnly: true }),
    redact: identity,
    // Build output and dev-server root of the same app.
    webRoots: [
      { origin: app.origin, directory: 'web/dist' },
      { origin: app.origin, directory: 'web' },
    ],
    ...overrides,
  });
}

function pageError(script: string): string {
  return [
    'Error: exploded 4',
    `    at explode (${app.origin}${script}:${String(throwAt.line)}:${String(throwAt.column)})`,
    `    at ${app.origin}/vendor/react.js:1:1`,
  ].join('\n');
}

beforeAll(async () => {
  workspace = await createWorkspace();
  workspace.write('web/src/app.ts', APP_TS);
  app = await serve(appFiles);
  foreign = await serve(foreignFiles);

  // Built bundle with an external map next to it (Vite build layout: web/dist/assets).
  appFiles.set('/assets/app.js', { body: `${compiled.js}//# sourceMappingURL=app.js.map\n` });
  appFiles.set('/assets/app.js.map', {
    body: JSON.stringify({ ...compiled.map, sources: ['../../src/app.ts'] }),
  });
  // Dev-server style module with an inline map, sources relative to the module URL.
  const inline = Buffer.from(JSON.stringify({ ...compiled.map, sources: ['app.ts'] })).toString(
    'base64',
  );
  appFiles.set('/src/app.ts', {
    body: `${compiled.js}//# sourceMappingURL=data:application/json;base64,${inline}\n`,
  });
  // Map announced through the SourceMap header.
  appFiles.set('/assets/header.js', {
    body: compiled.js,
    headers: { sourcemap: '/assets/app.js.map' },
  });
  // A map whose source escapes the workspace.
  workspace.write('../outside/app.ts', APP_TS);
  appFiles.set('/assets/escape.js', { body: `${compiled.js}//# sourceMappingURL=escape.js.map\n` });
  appFiles.set('/assets/escape.js.map', {
    body: JSON.stringify({ ...compiled.map, sources: [path.join(workspace.outside, 'app.ts')] }),
  });
  // A bundle that points at a map on a foreign origin.
  foreignFiles.set('/evil.js.map', { body: JSON.stringify(compiled.map) });
  appFiles.set('/assets/foreign.js', {
    body: `${compiled.js}//# sourceMappingURL=${foreign.origin}/evil.js.map\n`,
  });
  // A bundle whose inline map is over the cap.
  appFiles.set('/assets/huge.js', {
    body: `${compiled.js}//# sourceMappingURL=data:application/json;base64,${'A'.repeat(4096)}\n`,
  });
});

afterAll(async () => {
  await app.close();
  await foreign.close();
  workspace.cleanup();
});

describe('StackMapper browser stacks', () => {
  it('maps a bundle frame through its fetched map to the TypeScript source', async () => {
    const result = await mapper().mapBrowserStack(pageError('/assets/app.js'), 'page_error#1');
    expect(result.locations[0]).toMatchObject({
      file: 'web/src/app.ts',
      line: sourceThrow.line,
      column: sourceThrow.column,
      via: 'browser-source-map',
      source: 'browser',
      evidenceId: 'page_error#1',
    });
    // The vendor frame has no script on the server: dropped, not guessed.
    expect(result.dropped).toEqual([
      {
        evidenceId: 'page_error#1',
        location: `${app.origin}/vendor/react.js`,
        reason: 'fetch_failed',
      },
    ]);
  });

  it('decodes an inline data: map locally', async () => {
    const before = app.requests.length;
    const result = await mapper().mapBrowserStack(pageError('/src/app.ts'), 'page_error#2');
    expect(result.locations[0]).toMatchObject({ file: 'web/src/app.ts', line: sourceThrow.line });
    // Only the script (and the missing vendor script) were requested, no map.
    expect(app.requests.slice(before).map((r) => r.url)).toEqual([
      '/src/app.ts',
      '/vendor/react.js',
    ]);
  });

  it('follows the SourceMap response header', async () => {
    const result = await mapper().mapBrowserStack(pageError('/assets/header.js'), 'console#1');
    expect(result.locations[0]).toMatchObject({ file: 'web/src/app.ts', line: sourceThrow.line });
  });

  it('refuses a map on a foreign origin without requesting it', async () => {
    const result = await mapper().mapBrowserStack(pageError('/assets/foreign.js'), 'page_error#3');
    expect(result.locations).toEqual([]);
    expect(result.dropped[0]?.reason).toBe('foreign_map');
    expect(foreign.requests).toEqual([]);
  });

  it('never fetches a script from an origin outside the OriginSet', async () => {
    const stack = `Error: x\n    at f (${foreign.origin}/evil.js:1:1)`;
    const result = await mapper().mapBrowserStack(stack, 'page_error#4');
    expect(result.dropped).toEqual([
      {
        evidenceId: 'page_error#4',
        location: `${foreign.origin}/evil.js`,
        reason: 'foreign_script',
      },
    ]);
    expect(foreign.requests).toEqual([]);
  });

  it('drops a frame whose source resolves outside the workspace', async () => {
    const result = await mapper().mapBrowserStack(pageError('/assets/escape.js'), 'page_error#5');
    expect(result.locations).toEqual([]);
    expect(result.dropped[0]?.reason).toBe('outside_workspace');
  });

  it('refuses an inline map over the decoded size cap', async () => {
    const result = await mapper({ limits: { maxDataMapBytes: 1024 } }).mapBrowserStack(
      pageError('/assets/huge.js'),
      'page_error#6',
    );
    expect(result.dropped[0]?.reason).toBe('map_too_large');
  });

  it('caps fetched maps per run and caches maps per script', async () => {
    const limited = mapper({ limits: { maxMapsPerRun: 1 } });
    const first = await limited.mapBrowserStack(pageError('/assets/app.js'), 'a');
    const again = await limited.mapBrowserStack(pageError('/assets/app.js'), 'b');
    const other = await limited.mapBrowserStack(pageError('/assets/header.js'), 'c');
    expect(first.locations).toHaveLength(1);
    expect(again.locations).toHaveLength(1);
    expect(other.dropped[0]?.reason).toBe('map_limit');
    expect(limited.mapsFetched).toBe(1);
  });

  it('refuses a map that exceeds the decode budget', async () => {
    let tick = 0;
    const slow = mapper({ clock: () => (tick += 5_000) });
    const result = await slow.mapBrowserStack(pageError('/assets/app.js'), 'page_error#7');
    expect(result.dropped[0]?.reason).toBe('decode_budget');
  });

  it('refuses a fetched map over the size cap', async () => {
    const result = await mapper({ limits: { maxMapBytes: 16 } }).mapBrowserStack(
      pageError('/assets/app.js'),
      'page_error#8',
    );
    expect(result.dropped[0]?.reason).toBe('map_too_large');
  });

  it('refuses a map over the mapping caps without decoding it', async () => {
    let decodeChecks = 0;
    const capped = mapper({
      limits: { maxMapSegments: 2 },
      clock: () => {
        decodeChecks += 1;
        return 0;
      },
    });
    const result = await capped.mapBrowserStack(pageError('/assets/app.js'), 'page_error#9');
    expect(result.dropped[0]?.reason).toBe('map_too_large');
    expect(result.locations).toHaveLength(0);
    // Only the start of parsing read the clock: the map never reached the decoder.
    expect(decodeChecks).toBe(1);
  });

  it('stops loading maps once the run is cancelled', async () => {
    const controller = new AbortController();
    const origins = new OriginSet([app.origin]);
    const inner = new SafeHttpClient({ allowedOrigins: origins, loopbackOnly: true });
    const requested: string[] = [];
    const cancelling = mapper({
      signal: controller.signal,
      http: {
        get: async (url, init) => {
          requested.push(String(url));
          const response = await inner.get(url, init);
          // The run is cancelled while the first map is being fetched.
          if (String(url).endsWith('.map')) controller.abort();
          return response;
        },
      },
    });
    const first = await cancelling.mapBrowserStack(pageError('/assets/app.js'), 'a');
    const second = await cancelling.mapBrowserStack(pageError('/src/app.ts'), 'b');
    expect(first.locations).toHaveLength(0);
    expect(first.dropped[0]?.reason).toBe('cancelled');
    expect(second.dropped.map((frame) => frame.reason)).toEqual(['cancelled', 'cancelled']);
    expect(requested.filter((url) => url.includes('/src/app.ts'))).toHaveLength(0);
  });
});
