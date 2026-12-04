import { describe, expect, it } from 'vitest';
import { describeFailure, describeStatus, toEngineCallFailure } from '../src/engine/types';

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

describe('engine failure panel', () => {
  it('keeps the redacted stderr tail of the terminal failure', () => {
    expect(
      describeFailure({
        state: 'failed',
        instance: 3,
        exitCode: 3,
        message: 'it crashed 3 times',
        stderrTail: '  config OPENAI_API_KEY=[redacted]\nfixture crashing with code 3\n',
      }),
    ).toEqual({
      message: 'it crashed 3 times',
      exitCode: 3,
      stderrTail: 'config OPENAI_API_KEY=[redacted]\nfixture crashing with code 3',
    });
  });

  it('shows nothing unless the engine failed for good, and no empty output', () => {
    expect(describeFailure(undefined)).toBeUndefined();
    expect(describeFailure({ state: 'crashed', instance: 1, stderrTail: 'boom' })).toBeUndefined();
    expect(describeFailure({ state: 'failed', instance: 3, stderrTail: '  ' })).toEqual({
      message: 'The engine stopped and was not restarted.',
      exitCode: undefined,
      stderrTail: undefined,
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
    expect(toEngineCallFailure({ code: 'engine_busy', message: 'busy' }).code).toBe('engine_busy');
    expect(toEngineCallFailure({ code: 'engine_timeout', message: 'slow' }).code).toBe(
      'engine_timeout',
    );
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
