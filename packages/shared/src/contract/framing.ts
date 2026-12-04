const DEFAULT_MAX_LINE_LENGTH = 8 * 1024 * 1024;

// Symbols cannot collide with a value decoded from JSON.
export const FRAME_OVERSIZE = Symbol('oversize');
export const FRAME_PARSE_ERROR = Symbol('parse-error');
export type FrameDecoderEvent = typeof FRAME_OVERSIZE | typeof FRAME_PARSE_ERROR;

export interface FrameDecoderOptions {
  maxLineLength?: number;
}

export function encodeFrame(obj: unknown): string {
  const json = JSON.stringify(obj) as string | undefined;
  if (json === undefined) {
    throw new TypeError('Frame must be JSON-serializable');
  }
  return json + '\n';
}

export class FrameDecoder {
  readonly #maxLineLength: number;
  #line = '';
  #discarding = false;

  constructor({ maxLineLength = DEFAULT_MAX_LINE_LENGTH }: FrameDecoderOptions = {}) {
    if (!Number.isSafeInteger(maxLineLength) || maxLineLength <= 0) {
      throw new RangeError('maxLineLength must be a positive safe integer');
    }
    this.#maxLineLength = maxLineLength;
  }

  /** Returns parsed frames and decoder events in stream order. */
  push(chunk: string): unknown[] {
    const frames: unknown[] = [];
    let start = 0;

    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline === -1 ? chunk.length : newline;

      if (!this.#discarding) {
        if (this.#line.length + (end - start) > this.#maxLineLength) {
          this.#line = '';
          this.#discarding = true;
          frames.push(FRAME_OVERSIZE);
        } else {
          this.#line += chunk.slice(start, end);
        }
      }

      if (newline === -1) {
        break;
      }
      if (!this.#discarding) {
        try {
          frames.push(JSON.parse(this.#line));
        } catch {
          frames.push(FRAME_PARSE_ERROR);
        }
      }
      this.#line = '';
      this.#discarding = false;
      start = newline + 1;
    }

    return frames;
  }
}
