import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { z } from 'zod';
import {
  contract,
  defineMethod,
  dispatchRequest,
  encodeFrame,
  FrameDecoder,
  FRAME_OVERSIZE,
  FRAME_PARSE_ERROR,
  jsonRpcNotificationSchema,
  jsonRpcResponseSchema,
  JSON_RPC_ERROR_CODES,
} from '@verdict/shared';
import type { MethodHandlers, MethodName, ParamsOf, ResultOf } from '@verdict/shared';
import { getEngineMethods } from '../scripts/gen-engine-methods.js';

const ping = contract['engine.ping'];
const pingParams = { message: 'hello' };
const pingResult = { ...pingParams, engineVersion: '0.0.0', receivedAt: 1234 };

const handlers = {
  'engine.ping': (params) => Promise.resolve({ ...pingResult, message: params.message }),
  'engine.shutdown': () => Promise.resolve({ ok: true }),
} satisfies MethodHandlers;

function request(method: string, params?: unknown) {
  return { jsonrpc: '2.0', id: 7, method, params };
}

describe('engine contract', () => {
  it('retains the inferred method name, exposure, params and result', () => {
    expectTypeOf<MethodName>().toEqualTypeOf<
      | 'engine.ping'
      | 'engine.shutdown'
      | 'engine.run.start'
      | 'engine.run.cancel'
      | 'engine.run.llmFallback.answer'
      | 'engine.run.openapiApproval.answer'
      | 'engine.openapi.approvals.list'
      | 'engine.openapi.approvals.set'
      | 'engine.openapi.approvals.clear'
      | 'engine.visual.approve'
      | 'engine.visual.images'
      | 'engine.workspace.trustStatus'
      | 'engine.workspace.trust'
      | 'engine.providers.list'
      | 'engine.providers.save'
      | 'engine.providers.setKey'
      | 'engine.providers.removeKey'
      | 'engine.providers.models'
      | 'engine.providers.test'
      | 'engine.providers.roles.get'
      | 'engine.providers.roles.set'
      | 'engine.providers.consent.status'
      | 'engine.providers.consent.grant'
      | 'engine.providers.consent.revoke'
      | 'engine.providers.recalibrate'
      | 'engine.providers.calibration.get'
      | 'engine.auth.credentials.get'
      | 'engine.auth.credentials.set'
      | 'engine.auth.credentials.clear'
      | 'engine.runs.list'
      | 'engine.runs.get'
      | 'engine.runs.diff'
      | 'engine.runs.export'
      | 'engine.findings.list'
      | 'engine.bundle.get'
      | 'engine.evidence.read'
      | 'engine.heals.list'
      | 'engine.heals.approve'
      | 'engine.heals.reject'
      | 'shell.pickFolder'
    >();
    expectTypeOf(ping.name).toEqualTypeOf<'engine.ping'>();
    expectTypeOf(ping.exposure).toEqualTypeOf<'renderer'>();
    expectTypeOf<z.infer<typeof ping.params>>().toEqualTypeOf<{ message: string }>();
    expectTypeOf<z.infer<typeof ping.result>>().toEqualTypeOf<typeof pingResult>();
    expectTypeOf<ParamsOf<'engine.ping'>>().toEqualTypeOf<{ message: string }>();
    expectTypeOf<ResultOf<'engine.ping'>>().toEqualTypeOf<typeof pingResult>();
    expectTypeOf<ResultOf<'engine.shutdown'>>().toEqualTypeOf<{ ok: true }>();
    expectTypeOf<ResultOf<'shell.pickFolder'>>().toEqualTypeOf<{ path: string | null }>();
    expect(Object.isFrozen(ping)).toBe(true);
  });

  it('validates ping params and enforces the 200-character limit', () => {
    expect(ping.params.safeParse({ message: 'a'.repeat(200) }).success).toBe(true);
    expect(ping.params.safeParse({ message: 'a'.repeat(201) }).success).toBe(false);
    expect(ping.params.safeParse({ message: 123 }).success).toBe(false);
    expect(ping.params.safeParse({}).success).toBe(false);
  });

  it('validates shutdown and folder-picker params', () => {
    expect(contract['engine.shutdown'].params.safeParse({}).success).toBe(true);
    expect(contract['engine.shutdown'].params.safeParse({ extra: true }).success).toBe(false);
    const folderParams = contract['shell.pickFolder'].params;
    expect(folderParams.safeParse({}).success).toBe(true);
    expect(folderParams.safeParse({ title: 'a'.repeat(120) }).success).toBe(true);
    expect(folderParams.safeParse({ title: 'a'.repeat(121) }).success).toBe(false);
  });

  it('validates the LLM fallback answer and exposes it to the renderer', () => {
    const answer = contract['engine.run.llmFallback.answer'];
    expect(answer.exposure).toBe('renderer');
    expect(answer.params.safeParse({ runId: 'r1', proceed: false }).success).toBe(true);
    expect(answer.params.safeParse({ runId: 'r1' }).success).toBe(false);
    expect(answer.params.safeParse({ runId: '', proceed: true }).success).toBe(false);
    expect(answer.params.safeParse({ runId: 'r1', proceed: true, extra: 1 }).success).toBe(false);
    expect(answer.result.safeParse({ accepted: true }).success).toBe(true);
  });

  it('requires a run id and one image kind for visual review', () => {
    const review = { runId: 'run', findingId: 'finding' };
    const approve = contract['engine.visual.approve'];
    const images = contract['engine.visual.images'];
    expect(approve.params.parse(review)).toEqual(review);
    expect(approve.params.safeParse({ findingId: review.findingId }).success).toBe(false);
    for (const kind of ['baseline', 'candidate', 'diff']) {
      expect(images.params.parse({ ...review, kind })).toEqual({ ...review, kind });
    }
    expect(images.params.safeParse(review).success).toBe(false);
    expect(images.params.safeParse({ ...review, kind: 'all' }).success).toBe(false);
    expect(images.result.parse({ found: true, image: null })).toEqual({ found: true, image: null });
  });

  it('exposes the run history methods to the renderer with path-free ids', () => {
    const history = [
      'engine.runs.list',
      'engine.runs.get',
      'engine.runs.diff',
      'engine.runs.export',
      'engine.findings.list',
      'engine.bundle.get',
      'engine.evidence.read',
      'engine.heals.list',
      'engine.heals.approve',
      'engine.heals.reject',
    ] as const;
    for (const name of history) expect(contract[name].exposure).toBe('renderer');

    const read = contract['engine.evidence.read'].params;
    expect(read.safeParse({ runId: 'run-1', evidenceId: 'e-1_a' }).success).toBe(true);
    for (const evidenceId of ['../x', '..', 'a/b', 'a\b', 'C:x', '.x', '', 'a'.repeat(129)]) {
      expect(read.safeParse({ runId: 'run-1', evidenceId }).success).toBe(false);
      expect(read.safeParse({ runId: evidenceId, evidenceId: 'e1' }).success).toBe(false);
    }
    expect(read.safeParse({ runId: 'r', evidenceId: 'e', path: '/etc' }).success).toBe(false);

    const list = contract['engine.runs.list'].params;
    expect(list.parse({})).toEqual({ limit: 50 });
    expect(list.safeParse({ limit: 101 }).success).toBe(false);
    expect(list.safeParse({ cursor: '1800000000000:run-1' }).success).toBe(true);
    expect(list.safeParse({ cursor: '1:../run' }).success).toBe(false);

    const approve = contract['engine.heals.approve'].params;
    expect(approve.safeParse({ healId: 'spec-1:result-1' }).success).toBe(true);
    expect(approve.safeParse({ healId: 'spec-1' }).success).toBe(false);
    expect(approve.safeParse({ healId: '../a:b' }).success).toBe(false);

    const evidenceResult = contract['engine.evidence.read'].result;
    expect(
      evidenceResult.safeParse({
        ok: true,
        evidenceId: 'e1',
        kind: 'screenshot',
        content: { type: 'image', mimeType: 'image/jpeg', base64: 'AA==', bytes: 1 },
      }).success,
    ).toBe(true);
    expect(
      evidenceResult.safeParse({ ok: false, code: 'not_found', message: 'gone' }).success,
    ).toBe(true);
    const stale = contract['engine.heals.approve'].result.safeParse({
      ok: false,
      code: 'stale_heal',
      message: 'moved',
    });
    expect(stale.success).toBe(true);
    expect(
      contract['engine.bundle.get'].result.safeParse({ locations: { status: 'unknown' } }).success,
    ).toBe(false);
  });

  it('generates the sorted shell manifest and excludes internal methods', () => {
    const manifest = new URL(
      '../../../apps/desktop/src-tauri/generated/engine-methods.json',
      import.meta.url,
    );
    const extraInternal = defineMethod('engine.hidden', {
      params: contract['engine.shutdown'].params,
      result: contract['engine.shutdown'].result,
      exposure: 'internal',
    });
    const methods = getEngineMethods({
      'shell.pickFolder': contract['shell.pickFolder'],
      'engine.hidden': extraInternal,
      'engine.shutdown': contract['engine.shutdown'],
      'engine.ping': ping,
    });

    expect(methods).toEqual([
      { name: 'engine.ping', exposure: 'renderer' },
      { name: 'shell.pickFolder', exposure: 'shell-local' },
    ]);
    const generated = getEngineMethods(contract);
    expect(generated).toEqual(expect.arrayContaining(methods));
    expect(generated.map(({ name }) => name)).not.toContain('engine.shutdown');
    expect(readFileSync(manifest, 'utf8').replaceAll('\r\n', '\n')).toBe(
      JSON.stringify(generated, null, 2) + '\n',
    );
  });
});

describe('dispatchRequest', () => {
  it('dispatches ping and returns a valid JSON-RPC success response', async () => {
    const response = await dispatchRequest(contract, handlers, request(ping.name, pingParams));
    expect(response).toEqual({ jsonrpc: '2.0', id: 7, result: pingResult });
    expect(jsonRpcResponseSchema.safeParse(response).success).toBe(true);
  });

  it('dispatches internal engine methods', async () => {
    const response = await dispatchRequest(contract, handlers, request('engine.shutdown', {}));
    expect(response).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } });
  });

  it.each(['unknown.method', 'toString'])('rejects the unknown method %s', async (method) => {
    const response = await dispatchRequest(contract, handlers, request(method, {}));
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, message: 'Method not found' },
    });
  });

  it('rejects shell-local methods before calling a handler', async () => {
    const pickFolder = vi.fn(() => Promise.resolve({ path: null }));
    const suppliedHandlers = { ...handlers, 'shell.pickFolder': pickFolder };
    const response = await dispatchRequest(
      contract,
      suppliedHandlers,
      request('shell.pickFolder', {}),
    );
    expect(response).toMatchObject({ id: 7, error: { code: -32601 } });
    expect(pickFolder).not.toHaveBeenCalled();
  });

  it('returns an issue summary for invalid params without calling the handler', async () => {
    const handlePing = vi.fn(handlers['engine.ping']);
    const response = await dispatchRequest(
      contract,
      { 'engine.ping': handlePing },
      request(ping.name, { message: 123 }),
    );
    expect(response).toMatchObject({
      id: 7,
      error: { code: -32602, data: [{ path: ['message'] }] },
    });
    expect(handlePing).not.toHaveBeenCalled();
  });

  it('returns an internal error when the handler result fails validation', async () => {
    const badHandler = () => Promise.resolve({ ...pingResult, receivedAt: 0.5 });
    const response = await dispatchRequest(
      contract,
      { 'engine.ping': badHandler },
      request(ping.name, pingParams),
    );
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32603, message: 'Internal error' },
    });
    expect(jsonRpcResponseSchema.safeParse(response).success).toBe(true);
  });

  it('rejects invalid request ids and reports malformed JSON as a parse error', async () => {
    const invalid = { ...request(ping.name, pingParams), id: -1 };
    await expect(dispatchRequest(contract, handlers, invalid)).resolves.toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    await expect(dispatchRequest(contract, handlers, FRAME_PARSE_ERROR)).resolves.toMatchObject({
      id: null,
      error: { code: -32700 },
    });
  });
});

describe('JSON-RPC notifications', () => {
  it('requires engine.event and a params value', () => {
    const event = { jsonrpc: '2.0', method: 'engine.event', params: { ready: true } };
    expect(jsonRpcNotificationSchema.safeParse(event).success).toBe(true);
    expect(jsonRpcNotificationSchema.safeParse({ ...event, method: 'engine.ping' }).success).toBe(
      false,
    );
    expect(jsonRpcNotificationSchema.safeParse({ ...event, params: undefined }).success).toBe(
      false,
    );
    expect(jsonRpcNotificationSchema.safeParse({ ...event, id: 7 }).success).toBe(false);
  });
});

describe('NDJSON framing', () => {
  it('decodes multiple frames across chunks and preserves embedded newlines', () => {
    const decoder = new FrameDecoder();
    const first = { message: 'hello\nworld' };
    const chunk = encodeFrame(first);
    expect(decoder.push(chunk.slice(0, 5))).toEqual([]);
    expect(decoder.push(chunk.slice(5) + encodeFrame(null) + 'tru')).toEqual([first, null]);
    expect(decoder.push('e\n')).toEqual([true]);
  });

  it('reports oversize once, discards the rest of that line and decodes following frames', () => {
    const decoder = new FrameDecoder({ maxLineLength: 4 });
    expect(decoder.push('1234')).toEqual([]);
    expect(decoder.push('56')).toEqual([FRAME_OVERSIZE]);
    expect(decoder.push('7890')).toEqual([]);
    expect(decoder.push('0\nnull\n12345\ntrue\n')).toEqual([null, FRAME_OVERSIZE, true]);
  });

  it('returns a parse-error event and continues decoding', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push('{\n42\n')).toEqual([FRAME_PARSE_ERROR, 42]);
  });
});
