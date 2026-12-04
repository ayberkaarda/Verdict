import { describe, expect, it } from 'vitest';
import { parseFrameLine, parseV8Frames } from '../../../src/analysis/stack/frames.js';
import {
  findSourceMappingUrl,
  decodeDataUrl,
  parseSourceMap,
  SourceMapError,
} from '../../../src/analysis/stack/source-maps.js';
import { extractLoggedStacks, findRequestLine } from '../../../src/analysis/stack/stderr.js';

describe('parseV8Frames', () => {
  it('parses browser, Windows, POSIX and file URL frames', () => {
    const frames = parseV8Frames(
      [
        "TypeError: Cannot read properties of null (reading 'name')",
        '    at loadProfile (http://127.0.0.1:5173/assets/index-abc.js:1:2345)',
        '    at http://127.0.0.1:5173/assets/index-abc.js:3:10',
        '    at async Promise.all (index 0)',
        '    at loadReport (C:\\dev\\app\\api\\src\\server.ts:20:9)',
        '    at new Service (/home/u/app/src/service.ts:4:11)',
        '    at async handler (file:///C:/dev/app/src/route.ts:7:3)',
        '    at Layer.handle [as handle_request] (C:\\Program Files (x86)\\app\\lib\\layer.js:95:5)',
        '    at node:internal/process/task_queues:95:5',
        '    at eval (eval at run (http://127.0.0.1:5173/a.js:1:1), <anonymous>:1:1)',
        '    at <anonymous>',
      ].join('\n'),
    );
    expect(frames).toEqual([
      {
        functionName: 'loadProfile',
        location: 'http://127.0.0.1:5173/assets/index-abc.js',
        line: 1,
        column: 2345,
      },
      {
        functionName: null,
        location: 'http://127.0.0.1:5173/assets/index-abc.js',
        line: 3,
        column: 10,
      },
      {
        functionName: 'loadReport',
        location: 'C:\\dev\\app\\api\\src\\server.ts',
        line: 20,
        column: 9,
      },
      { functionName: 'Service', location: '/home/u/app/src/service.ts', line: 4, column: 11 },
      { functionName: 'handler', location: 'file:///C:/dev/app/src/route.ts', line: 7, column: 3 },
      {
        functionName: 'Layer.handle [as handle_request]',
        location: 'C:\\Program Files (x86)\\app\\lib\\layer.js',
        line: 95,
        column: 5,
      },
    ]);
  });

  it('rejects non-frame lines and zero positions', () => {
    expect(parseFrameLine('Error: boom')).toBeNull();
    expect(parseFrameLine('    at f (/x.js:0:1)')).toBeNull();
    expect(parseFrameLine('    at native')).toBeNull();
  });
});

describe('extractLoggedStacks', () => {
  const at = (line: string, time: number, stream: 'stdout' | 'stderr' = 'stderr') => ({
    line,
    at: time,
    stream,
  });

  it('finds stacks with their request line and ignores stdout', () => {
    const stacks = extractLoggedStacks([
      at('api listening on http://127.0.0.1:3201', 1, 'stdout'),
      at('Unhandled error on GET /api/report?x=1', 100),
      at('Error: report generation failed', 100),
      at('    at loadReport (C:\\dev\\app\\src\\server.ts:20:9)', 101),
      at('    at <anonymous> (C:\\dev\\app\\src\\server.ts:24:12)', 101),
      at('something else', 200),
      at('Error: second', 300),
      at('    at other (/srv/app/src/b.ts:1:2)', 300),
      at('    at fake (/x.js:1:1)', 300, 'stdout'),
    ]);
    expect(stacks).toHaveLength(2);
    expect(stacks[0]).toMatchObject({
      at: 100,
      message: 'Error: report generation failed',
      request: { method: 'GET', path: '/api/report' },
    });
    expect(stacks[0]?.frames).toHaveLength(2);
    expect(stacks[1]).toMatchObject({ at: 300, message: 'Error: second', request: null });
    expect(stacks[1]?.frames).toHaveLength(1);
  });

  it('folds an indented [cause] block into the stack above it', () => {
    const stacks = extractLoggedStacks([
      at('Error: outer', 1),
      at('    at a (/app/src/a.ts:1:1)', 1),
      at('  [cause]: Error: inner', 1),
      at('      at b (/app/src/b.ts:2:2)', 1),
    ]);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]?.frames.map((frame) => frame.location)).toEqual([
      '/app/src/a.ts',
      '/app/src/b.ts',
    ]);
  });

  it('does not take a request line from an earlier stack', () => {
    const stacks = extractLoggedStacks([
      at('Unhandled error on GET /api/report', 1),
      at('Error: one', 1),
      at('    at a (/app/src/a.ts:1:1)', 1),
      at('Error: two', 2),
      at('    at b (/app/src/b.ts:1:1)', 2),
    ]);
    expect(stacks[1]?.request).toBeNull();
  });

  it('reads request lines', () => {
    expect(findRequestLine('POST /api/items/%41 failed')).toEqual({
      method: 'POST',
      path: '/api/items/A',
    });
    expect(findRequestLine('no request here')).toBeNull();
  });
});

describe('source map references', () => {
  it('finds the last sourceMappingURL comment', () => {
    expect(
      findSourceMappingUrl('a();\n//# sourceMappingURL=old.map\n//# sourceMappingURL=app.js.map\n'),
    ).toBe('app.js.map');
    expect(findSourceMappingUrl('a();')).toBeNull();
  });

  it('finds a long inline map beyond the scanned tail', () => {
    const data = `data:application/json;base64,${'A'.repeat(10_000)}`;
    expect(findSourceMappingUrl(`a();\n//# sourceMappingURL=${data}\n`)).toBe(data);
  });

  it('caps decoded data: maps before and after decoding', () => {
    const json = JSON.stringify({ version: 3, sources: [], names: [], mappings: '' });
    const url = `data:application/json;base64,${Buffer.from(json).toString('base64')}`;
    expect(decodeDataUrl(url)).toBe(json);
    expect(() => decodeDataUrl(url, 10)).toThrow(SourceMapError);
    expect(() => decodeDataUrl(`data:application/json,${encodeURIComponent(json)}`, 10)).toThrow(
      SourceMapError,
    );
  });
});

describe('parseSourceMap caps', () => {
  const map = (mappings: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings, ...extra });

  it('rejects a map whose mappings exceed the segment cap before decoding', () => {
    expect(() =>
      parseSourceMap(map('AAAA,'.repeat(50)), 1_000, () => 0, { maxSegments: 10 }),
    ).toThrow(expect.objectContaining({ code: 'too_complex' }));
  });

  it('rejects a map whose mappings string exceeds the length cap', () => {
    expect(() =>
      parseSourceMap(map('AAAA;'.repeat(50)), 1_000, () => 0, { maxMappingsLength: 100 }),
    ).toThrow(expect.objectContaining({ code: 'too_complex' }));
  });

  it('counts the mappings of every section of an indexed map', () => {
    const section = (line: number) => ({
      offset: { line, column: 0 },
      map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA,'.repeat(8) },
    });
    const indexed = JSON.stringify({ version: 3, sections: [section(0), section(10)] });
    expect(() => parseSourceMap(indexed, 1_000, () => 0, { maxSegments: 10 })).toThrow(
      expect.objectContaining({ code: 'too_complex' }),
    );
    expect(parseSourceMap(indexed, 1_000, () => 0, { maxSegments: 100 }).sources).toEqual([
      'a.ts',
      'a.ts',
    ]);
  });

  it('accepts a map within the caps', () => {
    expect(parseSourceMap(map('AAAA,CAAC'), 1_000, () => 0).sources).toEqual(['a.ts']);
  });
});
