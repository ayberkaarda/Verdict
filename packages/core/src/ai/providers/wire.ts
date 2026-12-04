// Decoders for the two streaming wire formats providers use: newline-delimited JSON (Ollama) and
// server-sent events (OpenAI-compatible servers, Anthropic). Both are incremental and keep UTF-8
// sequences that straddle chunk boundaries intact.

/** Splits a byte stream into lines (without the line terminator); a final unterminated line is kept. */
export async function* decodeLines(body: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8');
  let pending = '';
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    let index = pending.indexOf('\n');
    while (index !== -1) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
      index = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending !== '') yield pending.endsWith('\r') ? pending.slice(0, -1) : pending;
}

/** Parses each non-empty NDJSON line. */
export async function* decodeNdjson(body: AsyncIterable<Buffer>): AsyncGenerator {
  for await (const line of decodeLines(body)) {
    if (line.trim() === '') continue;
    yield JSON.parse(line) as unknown;
  }
}

export interface SseEvent {
  /** The `event:` field, or `message` when absent. */
  readonly event: string;
  readonly data: string;
}

/** Server-sent events: `data:` lines joined with `\n`, dispatched on a blank line. */
export async function* decodeSse(body: AsyncIterable<Buffer>): AsyncGenerator<SseEvent> {
  let event = '';
  let data: string[] = [];
  let hasData = false;
  for await (const line of decodeLines(body)) {
    if (line === '') {
      if (hasData) yield { event: event === '' ? 'message' : event, data: data.join('\n') };
      event = '';
      data = [];
      hasData = false;
      continue;
    }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') {
      data.push(value);
      hasData = true;
    }
  }
  if (hasData) yield { event: event === '' ? 'message' : event, data: data.join('\n') };
}

/** A plain object view of an unknown JSON value, or `null`. */
export function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A finite non-negative integer count, or `null`. */
export function asCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
