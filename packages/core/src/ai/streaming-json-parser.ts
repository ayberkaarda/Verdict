const DEFAULT_MAX_ELEMENT_BYTES = 64 * 1024;

export type StreamingJsonError =
  | { readonly kind: 'element_too_large' | 'invalid_element'; readonly elementIndex: number }
  | { readonly kind: 'invalid_document' };

export interface StreamingJsonParserOptions {
  /** Name of the single top-level property. Defaults to `specs`. */
  readonly key?: string;
  /** UTF-8 size limit per element. Defaults to 64 KiB. */
  readonly maxElementBytes?: number;
  readonly onError?: (error: StreamingJsonError) => void;
}

type State =
  | 'object-start'
  | 'key-start'
  | 'key'
  | 'colon'
  | 'array-start'
  | 'first-element'
  | 'next-element'
  | 'element'
  | 'separator'
  | 'object-end'
  | 'complete'
  | 'failed';

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

/** Streams the values in a JSON object containing a single array property. */
export class StreamingJsonParser {
  private readonly key: string;
  private readonly maxElementBytes: number;
  private readonly maxKeyLength: number;
  private readonly onError: StreamingJsonParserOptions['onError'];
  private state: State = 'object-start';
  private ended = false;
  private invalidElement = false;
  private elementIndex = 0;
  private buffer: string[] = [];
  private bytes = 0;
  private highSurrogate = false;
  private oversized = false;
  private depth = 0;
  private inString = false;
  private escaped = false;
  private atom = false;

  constructor({
    key = 'specs',
    maxElementBytes = DEFAULT_MAX_ELEMENT_BYTES,
    onError,
  }: StreamingJsonParserOptions = {}) {
    if (!Number.isSafeInteger(maxElementBytes) || maxElementBytes <= 0) {
      throw new RangeError('maxElementBytes must be a positive safe integer');
    }
    this.key = key;
    this.maxKeyLength = key.length * 6 + 2; // Each UTF-16 code unit can be escaped as \uXXXX.
    this.maxElementBytes = maxElementBytes;
    this.onError = onError;
  }

  /** Returns completed values in stream order. Element errors are delivered through `onError`. */
  push(chunk: string): unknown[] {
    const values: unknown[] = [];
    if (this.ended) return values;
    for (let i = 0; i < chunk.length && this.state !== 'failed'; i += 1) {
      this.read(chunk.charAt(i), values);
    }
    return values;
  }

  /** Discards the remaining input. Oversized elements alone do not prevent framing completion. */
  end(): boolean {
    this.ended = true;
    this.buffer = [];
    return this.state === 'complete' && !this.invalidElement;
  }

  private read(char: string, values: unknown[]): void {
    if (this.state === 'element') {
      if (!this.atom || (!isWhitespace(char) && char !== ',' && char !== ']')) {
        this.readElement(char, values);
        return;
      }
      this.finishElement(values);
    }
    if (this.state === 'key') {
      this.readKey(char);
      return;
    }
    if (isWhitespace(char)) return;

    switch (this.state) {
      case 'object-start':
        this.expect(char, '{', 'key-start');
        break;
      case 'key-start':
        if (char !== '"') {
          this.fail();
          break;
        }
        this.buffer.push(char);
        this.state = 'key';
        break;
      case 'colon':
        this.expect(char, ':', 'array-start');
        break;
      case 'array-start':
        this.expect(char, '[', 'first-element');
        break;
      case 'first-element':
        if (char === ']') {
          this.state = 'object-end';
          break;
        }
        this.startElement(char);
        break;
      case 'next-element':
        this.startElement(char);
        break;
      case 'separator':
        if (char === ',') this.state = 'next-element';
        else this.expect(char, ']', 'object-end');
        break;
      case 'object-end':
        this.expect(char, '}', 'complete');
        break;
      default:
        this.fail();
    }
  }

  private expect(char: string, expected: string, next: State): void {
    if (char === expected) this.state = next;
    else this.fail();
  }

  private fail(): void {
    this.state = 'failed';
    this.buffer = [];
    this.onError?.({ kind: 'invalid_document' });
  }

  private readKey(char: string): void {
    this.buffer.push(char);
    if (this.buffer.length > this.maxKeyLength) {
      this.fail();
      return;
    }
    if (!this.closesString(char)) return;
    let key: unknown;
    try {
      key = JSON.parse(this.buffer.join(''));
    } catch {
      this.fail();
      return;
    }
    this.buffer = [];
    if (key === this.key) this.state = 'colon';
    else this.fail();
  }

  private closesString(char: string): boolean {
    if (this.escaped) {
      this.escaped = false;
      return false;
    }
    if (char === '\\') this.escaped = true;
    return char === '"';
  }

  private startElement(char: string): void {
    if (!'{["-0123456789tfn'.includes(char)) {
      this.fail();
      return;
    }
    this.state = 'element';
    this.depth = char === '{' || char === '[' ? 1 : 0;
    this.inString = char === '"';
    this.atom = this.depth === 0 && !this.inString;
    this.bytes = 0;
    this.highSurrogate = false;
    this.oversized = false;
    this.capture(char);
  }

  private readElement(char: string, values: unknown[]): void {
    this.capture(char);
    if (this.atom) return;
    if (this.inString) {
      if (!this.closesString(char)) return;
      this.inString = false;
    } else if (char === '"') {
      this.inString = true;
    } else if (char === '{' || char === '[') {
      this.depth += 1;
    } else if (char === '}' || char === ']') {
      this.depth -= 1;
    }
    if (this.depth === 0) this.finishElement(values);
  }

  private capture(char: string): void {
    if (this.oversized) return;
    const code = char.charCodeAt(0);
    if (this.highSurrogate && code >= 0xdc00 && code <= 0xdfff) {
      this.bytes += 1; // The preceding high surrogate has already contributed three bytes.
    } else {
      this.bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    }
    this.highSurrogate = code >= 0xd800 && code <= 0xdbff;
    if (this.bytes <= this.maxElementBytes) {
      this.buffer.push(char);
    } else {
      this.oversized = true;
      this.buffer = [];
      this.onError?.({ kind: 'element_too_large', elementIndex: this.elementIndex });
    }
  }

  private finishElement(values: unknown[]): void {
    if (!this.oversized) {
      try {
        const value: unknown = JSON.parse(this.buffer.join(''));
        values.push(value);
      } catch {
        this.invalidElement = true;
        this.onError?.({ kind: 'invalid_element', elementIndex: this.elementIndex });
      }
    }
    this.buffer = [];
    this.elementIndex += 1;
    this.state = 'separator';
  }
}
