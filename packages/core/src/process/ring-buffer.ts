// Per-service output ring buffer (SPEC §4.5): the last 200 lines of stdout and stderr, each passed
// through the redactor (SPEC §11.1) before it is stored or emitted.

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

export class LineRingBuffer {
  private readonly capacity: number;
  private readonly redact: RedactLine;
  private readonly entries: OutputLine[] = [];
  private readonly partial: Record<OutputStream, string> = { stdout: '', stderr: '' };
  private readonly listeners: ((line: OutputLine) => void)[] = [];

  constructor(redact: RedactLine, capacity = RING_BUFFER_LINES) {
    this.redact = redact;
    this.capacity = capacity;
  }

  /** Called with every stored (already redacted) line. */
  onLine(listener: (line: OutputLine) => void): void {
    this.listeners.push(listener);
  }

  /** Appends a decoded chunk; complete lines are redacted and stored, a trailing partial is held. */
  write(stream: OutputStream, chunk: string): void {
    let text = this.partial[stream] + chunk;
    let newline = text.indexOf('\n');
    while (newline >= 0) {
      this.store(stream, text.slice(0, newline).replace(/\r$/, ''));
      text = text.slice(newline + 1);
      newline = text.indexOf('\n');
    }
    while (text.length > MAX_LINE_LENGTH) {
      this.store(stream, text.slice(0, MAX_LINE_LENGTH));
      text = text.slice(MAX_LINE_LENGTH);
    }
    this.partial[stream] = text;
  }

  /** Stores any held partial lines (at stream end). */
  flush(): void {
    for (const stream of ['stdout', 'stderr'] as const) {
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

  private store(stream: OutputStream, raw: string): void {
    const entry: OutputLine = { stream, line: this.redact(raw), at: Date.now() };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) this.entries.splice(0, this.entries.length - this.capacity);
    for (const listener of this.listeners) listener(entry);
  }
}
