import { describe, expect, it } from 'vitest';
import { describeStatus, toEngineCallFailure } from '../src/engine/types';

describe('engine status', () => {
  it('labels every state with text, not only a colour', () => {
    expect(describeStatus(undefined)).toEqual({ label: 'Connecting', tone: 'neutral', busy: true });
    expect(describeStatus({ state: 'running', instance: 2, pid: 41 })).toEqual({
      label: 'Running',
      tone: 'passed',
      busy: false,
      detail: 'pid 41',
    });
    expect(describeStatus({ state: 'restarting', instance: 1, retryInMs: 500 })).toMatchObject({
      label: 'Restarting',
      busy: true,
      detail: 'in 0.5 s',
    });
    expect(describeStatus({ state: 'failed', instance: 3, message: 'gave up' })).toMatchObject({
      label: 'Failed',
      tone: 'failed',
      detail: 'gave up',
    });
  });
});

describe('engine call failures', () => {
  it('keeps the shell error code and the engine payload', () => {
    expect(
      toEngineCallFailure({
        code: 'engine_error',
        message: 'invalid params',
        engine: { code: -32602, message: 'invalid params', data: { path: ['message'] } },
      }),
    ).toEqual({
      code: 'engine_error',
      message: 'invalid params',
      engine: { code: -32602, message: 'invalid params', data: { path: ['message'] } },
    });
    expect(toEngineCallFailure({ code: 'method_not_allowed', message: 'no' })).toEqual({
      code: 'method_not_allowed',
      message: 'no',
    });
  });

  it('maps unknown shapes to an unknown failure', () => {
    expect(toEngineCallFailure({ code: 'weird', message: 'x' }).code).toBe('unknown');
    expect(toEngineCallFailure('window.__TAURI_INTERNALS__ is undefined')).toEqual({
      code: 'unknown',
      message: 'window.__TAURI_INTERNALS__ is undefined',
    });
    expect(toEngineCallFailure(42).code).toBe('unknown');
  });
});
