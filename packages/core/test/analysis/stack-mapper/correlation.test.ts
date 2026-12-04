import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EvidenceItem, FailedResult } from '../../../src/analysis/failure-types.js';
import { StackMapper, type ServiceOutput } from '../../../src/analysis/stack-mapper.js';
import { OriginSet } from '../../../src/network/origin-set.js';
import { APP_TS, createWorkspace, positionOf, type TempWorkspace } from './helpers.js';

// Correlating a 5xx response with a stack its service logged within ±2 s of the failing step.

const API = 'http://127.0.0.1:3201';
const WEB = 'http://127.0.0.1:5173';
const STEP_START = Date.parse('2026-12-05T10:00:00.000Z');
const STEP_END = STEP_START + 500;

let workspace: TempWorkspace;
const tsThrow = positionOf(APP_TS, 'new Error');

function mapper(): StackMapper {
  return new StackMapper({
    pathPolicy: workspace.policy,
    origins: new OriginSet([API, WEB]),
    http: {
      get: () => {
        throw new Error('no HTTP expected');
      },
    },
    redact: (text) => text.replaceAll('sk-live-secret', '[REDACTED]'),
  });
}

function response(id: string, url: string, text = `GET ${url} -> 500`): EvidenceItem {
  return { id, kind: 'http_response', text, url, status: 500 };
}

function failed(
  evidence: EvidenceItem[],
  window: { start: string | null; end: string | null } | null = null,
): FailedResult {
  return {
    resultId: 'r1',
    specId: 's1',
    specTitle: 'report page',
    failedStepIndex: 0,
    failedStepAction: 'goto',
    errorMessage: 'server error',
    urlPath: '/report',
    evidence,
    stepStartedAt: window === null ? new Date(STEP_START).toISOString() : window.start,
    stepEndedAt: window === null ? new Date(STEP_END).toISOString() : window.end,
  };
}

function stack(at: number, options: { request?: string; file?: string; message?: string } = {}) {
  const file = options.file ?? path.join(workspace.root, 'api', 'src', 'server.ts');
  const lines = [];
  if (options.request !== undefined)
    lines.push({ line: `Unhandled error on ${options.request}`, at, stream: 'stderr' as const });
  lines.push(
    { line: options.message ?? 'Error: exploded 4', at, stream: 'stderr' as const },
    {
      line: `    at explode (${file}:${String(tsThrow.line)}:${String(tsThrow.column)})`,
      at,
      stream: 'stderr' as const,
    },
    { line: `    at render (${file}:2:3)`, at, stream: 'stderr' as const },
  );
  return lines;
}

function api(lines: ServiceOutput['lines']): ServiceOutput {
  return { name: 'api', origins: [API], lines };
}

beforeAll(async () => {
  workspace = await createWorkspace();
  workspace.write('api/src/server.ts', `${APP_TS}// key sk-live-secret\n`);
  workspace.write(
    'api/src/long.ts',
    Array.from({ length: 200 }, (_, i) => `// line ${String(i + 1)}`).join('\n'),
  );
});

afterAll(() => {
  workspace.cleanup();
});

describe('StackMapper server correlation', () => {
  it('picks the stack whose request line matches the response', async () => {
    const result = await mapper().locate(failed([response('net#1', `${API}/api/report?full=1`)]), [
      api([
        ...stack(STEP_START + 100, {
          request: 'GET /api/items',
          file: path.join(workspace.root, 'api', 'src', 'long.ts'),
        }),
        ...stack(STEP_START + 200, { request: 'GET /api/report' }),
      ]),
    ]);
    expect(result.location).toBe('mapped');
    expect(result.serverErrors).toEqual([
      {
        evidenceId: 'net#1',
        outcome: 'located',
        service: 'api',
        correlation: 'request-line',
        stackEvidenceId: 'stack#1',
        confidence: 0.9,
      },
    ]);
    expect(result.locations[0]).toMatchObject({
      file: 'api/src/server.ts',
      line: tsThrow.line,
      column: tsThrow.column,
      via: 'server-stack',
      source: 'server',
      evidenceId: 'stack#1',
      confidence: 0.9,
    });
    expect(result.stackEvidence).toEqual([
      expect.objectContaining({ id: 'stack#1', kind: 'stack', service: 'api' }),
    ]);
    expect(result.stackEvidence[0]?.text).toContain('Unhandled error on GET /api/report');
    // The excerpt covers the whole short file and is redacted.
    expect(result.excerpts[0]).toMatchObject({
      file: 'api/src/server.ts',
      startLine: 1,
      focusLine: tsThrow.line,
    });
    expect(result.excerpts[0]?.text).toContain('[REDACTED]');
    expect(result.excerpts[0]?.text).not.toContain('sk-live-secret');
  });

  it('reports a silent 500 as unknown even when another request logged a stack', async () => {
    const result = await mapper().locate(failed([response('net#2', `${API}/api/stats`)]), [
      api(stack(STEP_START + 200, { request: 'GET /api/report' })),
    ]);
    expect(result.location).toBe('unknown');
    expect(result.locations).toEqual([]);
    expect(result.stackEvidence).toEqual([]);
    expect(result.serverErrors).toEqual([
      { evidenceId: 'net#2', outcome: 'unknown', reason: 'no_correlated_stack' },
    ]);
  });

  it('locates the logged 500 and leaves the silent one unknown in the same result', async () => {
    const result = await mapper().correlateServerErrors(
      failed([response('net#1', `${API}/api/report`), response('net#2', `${API}/api/stats`)]),
      [api(stack(STEP_START + 200, { request: 'GET /api/report' }))],
    );
    expect(result.serverErrors.map((e) => e.outcome)).toEqual(['located', 'unknown']);
  });

  it('ignores stacks outside the ±2 s window', async () => {
    const lines = [...stack(STEP_START - 2_500), ...stack(STEP_END + 2_100)];
    const result = await mapper().locate(failed([response('net#1', `${API}/api/report`)]), [
      api(lines),
    ]);
    expect(result.location).toBe('unknown');
  });

  it('correlates an unlabelled stack heuristically with lower confidence', async () => {
    const result = await mapper().correlateServerErrors(
      failed([response('net#1', `${API}/api/report`)]),
      [api(stack(STEP_END + 1_500))],
    );
    expect(result.serverErrors[0]).toMatchObject({
      outcome: 'located',
      correlation: 'only-in-window',
      confidence: 0.6,
    });
    expect(result.locations[0]?.confidence).toBe(0.6);
  });

  it('lowers confidence further when several stacks share the window and picks the closest', async () => {
    const long = path.join(workspace.root, 'api', 'src', 'long.ts');
    const result = await mapper().correlateServerErrors(
      failed([response('net#1', `${API}/api/report`)]),
      [api([...stack(STEP_START - 1_500, { file: long }), ...stack(STEP_START + 100)])],
    );
    expect(result.serverErrors[0]).toMatchObject({
      correlation: 'one-of-several',
      confidence: 0.35,
    });
    expect(result.locations[0]?.file).toBe('api/src/server.ts');
  });

  it('does not match a stack logged for another method', async () => {
    const result = await mapper().correlateServerErrors(
      failed([response('net#1', `${API}/api/report`, `GET ${API}/api/report 500`)]),
      [api(stack(STEP_START + 100, { request: 'POST /api/report' }))],
    );
    expect(result.serverErrors[0]).toMatchObject({
      outcome: 'unknown',
      reason: 'no_correlated_stack',
    });
  });

  it('never takes a stack from a service that does not own the response origin', async () => {
    // The web dev server answered; the api service logged a stack, but nothing ties the two.
    const result = await mapper().correlateServerErrors(
      failed([response('net#1', `${WEB}/api/report`)]),
      [{ name: 'web', origins: [WEB], lines: [] }, api(stack(STEP_START + 100))],
    );
    expect(result.serverErrors[0]).toMatchObject({
      outcome: 'unknown',
      reason: 'no_correlated_stack',
    });
    // A request line for the same path but another method does not tie it either.
    const otherMethod = await mapper().correlateServerErrors(
      failed([response('net#1', `${WEB}/api/report`)]),
      [
        { name: 'web', origins: [WEB], lines: [] },
        api(stack(STEP_START + 100, { request: 'POST /api/report' })),
      ],
    );
    expect(otherMethod.serverErrors[0]).toMatchObject({
      outcome: 'unknown',
      reason: 'no_correlated_stack',
    });
  });

  it('ties an undeclared proxy upstream only through its request line, at lower confidence', async () => {
    // The Vite dev server proxies /api to the api service; nothing declares the proxy.
    const proxied = await mapper().correlateServerErrors(
      failed([response('net#1', `${WEB}/api/report`)]),
      [
        { name: 'web', origins: [WEB], lines: [] },
        api(stack(STEP_START + 100, { request: 'GET /api/report' })),
      ],
    );
    expect(proxied.serverErrors[0]).toMatchObject({
      outcome: 'located',
      service: 'api',
      correlation: 'request-line',
      confidence: 0.72,
    });
    expect(proxied.locations[0]).toMatchObject({ file: 'api/src/server.ts', confidence: 0.72 });
    // The owner's own matching stack wins over the upstream's.
    const owned = await mapper().correlateServerErrors(
      failed([response('net#1', `${API}/api/report`)]),
      [
        api(stack(STEP_START + 100, { request: 'GET /api/report' })),
        {
          name: 'web',
          origins: [WEB],
          lines: stack(STEP_START + 100, { request: 'GET /api/report' }),
        },
      ],
    );
    expect(owned.serverErrors[0]).toMatchObject({ service: 'api', confidence: 0.9 });
  });

  it('follows a declared proxy from the owning service to its upstream', async () => {
    const web: ServiceOutput = { name: 'web', origins: [WEB], lines: [], proxiesTo: ['api'] };
    const labelled = await mapper().correlateServerErrors(
      failed([response('net#1', `${WEB}/api/report`)]),
      [web, api(stack(STEP_START + 100, { request: 'GET /api/report' }))],
    );
    expect(labelled.serverErrors[0]).toMatchObject({
      outcome: 'located',
      service: 'api',
      correlation: 'request-line',
      confidence: 0.9,
    });
  });

  it('correlates each response with its own timestamp, not the step window', async () => {
    // A long step: the response came back 10 s after the step started.
    const window = {
      start: new Date(STEP_START).toISOString(),
      end: new Date(STEP_START + 12_000).toISOString(),
    };
    const at = STEP_START + 10_000;
    const timed = { ...response('net#1', `${API}/api/report`), at };
    // A stack logged at the start of the step (inside the step window, 10 s before the response).
    const early = await mapper().correlateServerErrors(failed([timed], window), [
      api(stack(STEP_START + 100)),
    ]);
    expect(early.serverErrors[0]).toMatchObject({
      outcome: 'unknown',
      reason: 'no_correlated_stack',
    });
    // The stack logged when the response was sent is the one picked.
    const long = path.join(workspace.root, 'api', 'src', 'long.ts');
    const picked = await mapper().correlateServerErrors(failed([timed], window), [
      api([...stack(STEP_START + 100, { file: long }), ...stack(at - 50)]),
    ]);
    expect(picked.serverErrors[0]).toMatchObject({
      outcome: 'located',
      correlation: 'only-in-window',
    });
    expect(picked.locations[0]?.file).toBe('api/src/server.ts');
  });

  it('uses the response timestamp when the step window is missing', async () => {
    const at = STEP_START + 100;
    const result = await mapper().correlateServerErrors(
      failed([{ ...response('net#1', `${API}/api/report`), at }], { start: null, end: null }),
      [api(stack(at))],
    );
    expect(result.serverErrors[0]).toMatchObject({ outcome: 'located' });
  });

  it('reports unknown without a step window or with an unmappable stack', async () => {
    const noWindow = await mapper().correlateServerErrors(
      failed([response('net#1', `${API}/api/report`)], { start: null, end: null }),
      [api(stack(STEP_START))],
    );
    expect(noWindow.serverErrors[0]).toMatchObject({
      outcome: 'unknown',
      reason: 'no_step_window',
    });

    const vendor = path.join(workspace.outside, 'lib.js');
    const unmappable = await mapper().correlateServerErrors(
      failed([response('net#1', `${API}/api/report`)]),
      [api(stack(STEP_START, { file: vendor }))],
    );
    expect(unmappable.serverErrors[0]).toMatchObject({
      outcome: 'unknown',
      reason: 'stack_not_mappable',
      stackEvidenceId: 'stack#1',
    });
  });

  it('numbers new stack evidence after existing stack items', async () => {
    const existing: EvidenceItem = { id: 'stack#4', kind: 'stack', text: 'old' };
    const result = await mapper().correlateServerErrors(
      failed([existing, response('net#1', `${API}/api/report`)]),
      [api(stack(STEP_START, { request: 'GET /api/report' }))],
    );
    expect(result.stackEvidence[0]?.id).toBe('stack#5');
  });

  it('excerpts ±40 lines around a location', async () => {
    const long = path.join(workspace.root, 'api', 'src', 'long.ts');
    const lines = [
      { line: 'Error: deep', at: STEP_START, stream: 'stderr' as const },
      { line: `    at deep (${long}:100:1)`, at: STEP_START, stream: 'stderr' as const },
    ];
    const result = await mapper().locate(failed([response('net#1', `${API}/api/report`)]), [
      api(lines),
    ]);
    expect(result.excerpts[0]).toMatchObject({
      file: 'api/src/long.ts',
      startLine: 60,
      endLine: 140,
      focusLine: 100,
    });
    expect(result.excerpts[0]?.text.split('\n')).toHaveLength(81);
  });
});
