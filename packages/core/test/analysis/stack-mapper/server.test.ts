import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StackMapper } from '../../../src/analysis/stack-mapper.js';
import { OriginSet } from '../../../src/network/origin-set.js';
import {
  APP_TS,
  compileTs,
  createWorkspace,
  identity,
  positionOf,
  type TempWorkspace,
} from './helpers.js';

// Server stacks: frames already mapped by --enable-source-maps are verified through PathPolicy;
// unmapped dist frames are mapped with the adjacent map read through PathPolicy.

let workspace: TempWorkspace;
const compiled = compileTs(APP_TS, 'server.ts');
const jsThrow = positionOf(compiled.js, 'new Error');
const tsThrow = positionOf(APP_TS, 'new Error');

function mapper(): StackMapper {
  const fail = (): never => {
    throw new Error('server stacks must not use HTTP');
  };
  return new StackMapper({
    pathPolicy: workspace.policy,
    origins: new OriginSet(),
    http: { get: fail },
    redact: identity,
  });
}

const frame = (
  file: string,
  line = jsThrow.line,
  column = jsThrow.column,
  name = 'explode',
): string => `    at ${name} (${file}:${String(line)}:${String(column)})`;

beforeAll(async () => {
  workspace = await createWorkspace();
  workspace.write('api/src/server.ts', APP_TS);
  const map = JSON.stringify({ ...compiled.map, sources: ['../src/server.ts'] });
  workspace.write('api/dist/server.js', `${compiled.js}//# sourceMappingURL=server.js.map\n`);
  workspace.write('api/dist/server.js.map', map);
  workspace.write('api/dist/adjacent.js', compiled.js);
  workspace.write('api/dist/adjacent.js.map', map);
  const inline = Buffer.from(map).toString('base64');
  workspace.write(
    'api/dist/inline.js',
    `${compiled.js}//# sourceMappingURL=data:application/json;base64,${inline}\n`,
  );
  workspace.write('api/dist/plain.js', compiled.js);
  workspace.write('api/dist/escape.js', `${compiled.js}//# sourceMappingURL=escape.js.map\n`);
  workspace.write(
    'api/dist/escape.js.map',
    JSON.stringify({ ...compiled.map, sources: ['../../../outside/server.ts'] }),
  );
  workspace.write('../outside/server.ts', APP_TS);
  workspace.write('node_modules/router/layer.js', 'module.exports = {};\n');
});

afterAll(() => {
  workspace.cleanup();
});

describe('StackMapper server stacks', () => {
  it('keeps a frame already mapped to TypeScript (--enable-source-maps)', async () => {
    const file = path.join(workspace.root, 'api', 'src', 'server.ts');
    const result = await mapper().mapServerStack(
      [
        'Error: exploded 4',
        frame(file, tsThrow.line, tsThrow.column),
        frame(file, 2, 3, 'render'),
      ].join('\n'),
      'stack#1',
    );
    expect(result.locations).toEqual([
      expect.objectContaining({
        file: 'api/src/server.ts',
        line: tsThrow.line,
        column: tsThrow.column,
        via: 'server-stack',
        source: 'server',
        confidence: 0.9,
      }),
      expect.objectContaining({ line: 2, confidence: 0.72 }),
    ]);
  });

  it('accepts file: URL frames', async () => {
    const url = pathToFileURL(path.join(workspace.root, 'api', 'src', 'server.ts')).href;
    const result = await mapper().mapServerStack(`Error: x\n${frame(url, 3, 3)}`, 'stack#1');
    expect(result.locations[0]).toMatchObject({ file: 'api/src/server.ts', line: 3 });
  });

  it.each([
    ['its sourceMappingURL', 'server.js'],
    ['the adjacent .map file', 'adjacent.js'],
    ['an inline data: map', 'inline.js'],
  ])('maps an unmapped dist frame through %s', async (_label, script) => {
    const file = path.join(workspace.root, 'api', 'dist', script);
    const result = await mapper().mapServerStack(`Error: x\n${frame(file)}`, 'stack#2');
    expect(result.locations[0]).toMatchObject({
      file: 'api/src/server.ts',
      line: tsThrow.line,
      column: tsThrow.column,
      via: 'server-source-map',
    });
  });

  it('keeps a plain JavaScript frame without a map as its own source', async () => {
    const file = path.join(workspace.root, 'api', 'dist', 'plain.js');
    const result = await mapper().mapServerStack(`Error: x\n${frame(file)}`, 'stack#3');
    expect(result.locations[0]).toMatchObject({ file: 'api/dist/plain.js', via: 'server-stack' });
  });

  it('drops frames outside the workspace, in dependencies or in Node internals', async () => {
    const outside = path.join(workspace.outside, 'server.ts');
    const dependency = path.join(workspace.root, 'node_modules', 'router', 'layer.js');
    const escape = path.join(workspace.root, 'api', 'dist', 'escape.js');
    const result = await mapper().mapServerStack(
      [
        'Error: x',
        frame(outside, 1, 1),
        frame(dependency, 1, 1),
        frame(escape),
        '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
        frame('http://127.0.0.1:1/x.js', 1, 1),
      ].join('\n'),
      'stack#4',
    );
    expect(result.locations).toEqual([]);
    expect(result.dropped.map((d) => d.reason)).toEqual([
      'outside_workspace',
      'dependency',
      'outside_workspace',
      'unsupported_location',
    ]);
  });
});
