import { SafeHttpError } from '../../network/safe-http-client.js';

export type ProviderErrorCode =
  /** The server answered with a non-success status. */
  | 'http_status'
  /** The server answered with a redirect; provider requests never follow one. */
  | 'redirect_refused'
  /** The server rejected an optional field and no fallback retry was allowed or left. */
  | 'rejected_field'
  /** The server reported an error inside the stream. */
  | 'stream_error'
  /** The stream ended before the server signalled completion. */
  | 'incomplete'
  /** The answer could not be understood. */
  | 'protocol'
  /** The model declined the request (Anthropic `stop_reason: refusal`). */
  | 'refused'
  | 'timeout'
  | 'aborted'
  | 'network';

export class ProviderError extends Error {
  override readonly name = 'ProviderError';
  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    readonly status: number | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  /** A failure a caller may recover from by retrying or continuing with what it already has. */
  get recoverable(): boolean {
    return this.code !== 'aborted' && this.code !== 'rejected_field';
  }
}

/** Maps any failure from the HTTP layer or a decoder to a `ProviderError`. */
export function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof SafeHttpError) {
    switch (error.code) {
      case 'timeout':
        return new ProviderError('timeout', error.message, null, { cause: error });
      case 'aborted':
        return new ProviderError('aborted', error.message, null, { cause: error });
      default:
        return new ProviderError('network', error.message, null, { cause: error });
    }
  }
  return new ProviderError(
    'network',
    error instanceof Error ? error.message : 'Provider request failed',
    null,
    { cause: error },
  );
}
