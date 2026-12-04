/** Sidecar lifecycle states reported on `engine://status` (see the shell's supervisor). */
export type EngineState = 'starting' | 'running' | 'crashed' | 'restarting' | 'failed' | 'stopped';

export interface EngineStatusPayload {
  state: EngineState;
  instance: number;
  pid?: number;
  exitCode?: number;
  retryInMs?: number;
  message?: string;
  stderrTail?: string;
}

/** Error codes of a rejected `engine_call`. */
export type EngineCallErrorCode =
  | 'forbidden_caller'
  | 'method_not_allowed'
  | 'request_too_large'
  | 'invalid_params'
  | 'engine_unavailable'
  | 'engine_disconnected'
  | 'engine_error'
  | 'shell_error'
  | 'unknown';

export interface EngineCallFailure {
  code: EngineCallErrorCode;
  message: string;
  engine?: { code: number; message: string; data?: unknown };
}

const KNOWN_CODES = new Set<string>([
  'forbidden_caller',
  'method_not_allowed',
  'request_too_large',
  'invalid_params',
  'engine_unavailable',
  'engine_disconnected',
  'engine_error',
  'shell_error',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Normalises whatever an invoke rejected with into an `EngineCallFailure`. */
export function toEngineCallFailure(error: unknown): EngineCallFailure {
  if (isRecord(error)) {
    const { code, message, engine } = error;
    if (typeof code === 'string' && typeof message === 'string') {
      const known = KNOWN_CODES.has(code) ? (code as EngineCallErrorCode) : 'unknown';
      if (
        isRecord(engine) &&
        typeof engine['code'] === 'number' &&
        typeof engine['message'] === 'string'
      ) {
        return {
          code: known,
          message,
          engine: { code: engine['code'], message: engine['message'], data: engine['data'] },
        };
      }
      return { code: known, message };
    }
  }
  if (typeof error === 'string') {
    return { code: 'unknown', message: error };
  }
  if (error instanceof Error) {
    return { code: 'unknown', message: error.message };
  }
  return { code: 'unknown', message: 'The engine call failed.' };
}

/** What the status pill shows. `unknown` means no status has been received yet. */
export type StatusTone = 'neutral' | 'accent' | 'passed' | 'failed';

export interface StatusView {
  label: string;
  tone: StatusTone;
  /** A pulsing dot marks a transient state. */
  busy: boolean;
  detail?: string | undefined;
}

export function describeStatus(status: EngineStatusPayload | undefined): StatusView {
  if (status === undefined) {
    return { label: 'Connecting', tone: 'neutral', busy: true };
  }
  switch (status.state) {
    case 'starting':
      return { label: 'Starting', tone: 'accent', busy: true };
    case 'running':
      return {
        label: 'Running',
        tone: 'passed',
        busy: false,
        detail: status.pid === undefined ? undefined : `pid ${String(status.pid)}`,
      };
    case 'crashed':
      return { label: 'Crashed', tone: 'failed', busy: false, detail: status.message };
    case 'restarting':
      return {
        label: 'Restarting',
        tone: 'accent',
        busy: true,
        detail:
          status.retryInMs === undefined
            ? undefined
            : `in ${(status.retryInMs / 1000).toFixed(1)} s`,
      };
    case 'failed':
      return { label: 'Failed', tone: 'failed', busy: false, detail: status.message };
    case 'stopped':
      return { label: 'Stopped', tone: 'neutral', busy: false };
  }
}
