import { invoke } from '@tauri-apps/api/core';
import { type UnlistenFn, listen } from '@tauri-apps/api/event';
import type { MethodName, ParamsOf, ResultOf } from '@verdict/shared';
import { type EngineCallFailure, type EngineStatusPayload, toEngineCallFailure } from './types';

/** Engine notifications, forwarded by the shell unchanged. */
export interface EngineNotification {
  method: string;
  params?: unknown;
}

/**
 * Calls an engine method through the shell's only command. The shell checks the caller, the
 * allowlist and the size; the engine validates params and result with the shared contract.
 */
export async function engineCall<M extends MethodName>(
  method: M,
  params: ParamsOf<M>,
): Promise<ResultOf<M>> {
  try {
    return await invoke<ResultOf<M>>('engine_call', { method, params });
  } catch (error) {
    throw new EngineCallError(toEngineCallFailure(error));
  }
}

export class EngineCallError extends Error {
  readonly failure: EngineCallFailure;

  constructor(failure: EngineCallFailure) {
    super(failure.message);
    this.name = 'EngineCallError';
    this.failure = failure;
  }
}

export function onEngineStatus(
  handler: (status: EngineStatusPayload) => void,
): Promise<UnlistenFn> {
  return listen<EngineStatusPayload>('engine://status', (event) => {
    handler(event.payload);
  });
}

export function onEngineEvent(handler: (event: EngineNotification) => void): Promise<UnlistenFn> {
  return listen<EngineNotification>('engine://event', (event) => {
    handler(event.payload);
  });
}
