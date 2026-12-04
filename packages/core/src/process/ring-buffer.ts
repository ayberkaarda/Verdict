// Per-service output ring buffer (SPEC §4.5): the last 200 lines of stdout and stderr. Each output
// stream passes through its own streaming redactor (SPEC §11.1) before it is split into lines, so a
// secret that spans chunks, the line-length cap or several lines (a private key) is still masked.

import { createRedactor, type RedactionStream } from '../security/redactor.js';

export const RING_BUFFER_LINES = 200;
/** Longer lines are split so one runaway line cannot grow the buffer without bound. */
export const MAX_LINE_LENGTH = 4096;

export type OutputStream = 'stdout' | 'stderr';

export interface OutputLine {
  readonly stream: OutputStream;
  readonly line: string;
  readonly at: number;
}

export type RedactLine = (line: string) => string;

/** A redactor that can open independent streams, such as the one from `createRedactor()`. */
export interface StreamingRedactor {
  stream(): RedactionStream;
}

const STREAMS: readonly OutputStream[] = ['stdout', 'stderr'];

export class LineRingBuffer {
  private readonly capacity: number;
  private readonly redactLine: RedactLine | undefined;
  private readonly redactors: Record<OutputStream, RedactionStream>;
  private readonly entries: OutputLine[] = [];
  private readonly partial: Record<OutputStream, string> = { stdout: '', stderr: '' };
  private readonly listeners: ((line: OutputLine) => void)[] = [];

  /**
   * With a {@link StreamingRedactor}, each stream is redacted as a stream before it is split. A
   * plain line function is applied to every finished line after the built-in streaming patterns,
   * so it can add masks but never sees a secret cut in half by the buffer. `lineRedact` adds such a
   * line function to a streaming redactor.
   */
  constructor(
    redact: RedactLine | StreamingRedactor,
    capacity = RING_BUFFER_LINES,
    lineRedact?: RedactLine,
  ) {
    const streaming = typeof redact === 'function' ? createRedactor({}) : redact;
    this.redactLine = typeof redact === 'function' ? redact : lineRedact;
    this.redactors = { stdout: streaming.stream(), stderr: streaming.stream() };
    this.capacity = capacity;
  }

  /** Called with every stored (already redacted) line. */
  onLine(listener: (line: OutputLine) => void): void {
    this.listeners.push(listener);
  }

  /** Appends a decoded chunk; it is redacted, then complete lines are stored and a partial held. */
  write(stream: OutputStream, chunk: string): void {
    this.append(stream, this.redactors[stream].push(chunk));
  }

  /** Flushes the redactors and stores any held partial lines (at stream end). */
  flush(): void {
    for (const stream of STREAMS) {
      this.append(stream, this.redactors[stream].end());
      if (this.partial[stream].length > 0) this.store(stream, this.partial[stream]);
      this.partial[stream] = '';
    }
  }

  lines(): readonly OutputLine[] {
    return [...this.entries];
  }

  /** The last `count` lines, optionally of one stream. */
  tail(count: number, stream?: OutputStream): OutputLine[] {
    const selected = stream === undefined ? this.entries : this.entries.filter((e) => e.stream === stream);
    return selected.slice(Math.max(0, selected.length - count));
  }

  /** Splits already redacted text into lines. */
  private append(stream: OutputStream, redacted: string): void {
    if (redacted.length === 0) return;
    let text = this.partial[stream] + redacted;
    let newline = text.indexOf('\n');
    while (newline >= 0) {
      this.storeCapped(stream, text.slice(0, newline).replace(/\r$/, ''));
      text = text.slice(newline + 1);
      newline = text.indexOf('\n');
    }
    while (text.length > MAX_LINE_LENGTH) {
      this.store(stream, text.slice(0, MAX_LINE_LENGTH));
      text = text.slice(MAX_LINE_LENGTH);
    }
    this.partial[stream] = text;
  }

  /** Stores a complete line, split into pieces of at most {@link MAX_LINE_LENGTH}. */
  private storeCapped(stream: OutputStream, line: string): void {
    let rest = line;
    while (rest.length > MAX_LINE_LENGTH) {
      this.store(stream, rest.slice(0, MAX_LINE_LENGTH));
      rest = rest.slice(MAX_LINE_LENGTH);
    }
    this.store(stream, rest);
  }

  private store(stream: OutputStream, redacted: string): void {
    const line = this.redactLine === undefined ? redacted : this.redactLine(redacted);
    const entry: OutputLine = { stream, line, at: Date.now() };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) this.entries.splice(0, this.entries.length - this.capacity);
    for (const listener of this.listeners) listener(entry);
  }
}
