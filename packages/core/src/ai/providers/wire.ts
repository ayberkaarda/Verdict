// Decoders for the two streaming wire formats providers use: newline-delimited JSON (Ollama) and
// server-sent events (OpenAI-compatible servers, Anthropic). Both are incremental and linear in the
// input: every incoming chunk is scanned once, the unterminated tail of a line is kept as byte
// fragments (never re-scanned), and a line or an SSE event that grows past its cap fails the stream
// before anything is joined or parsed. A line is decoded only once it is complete, so UTF-8
// sequences that straddle chunk boundaries stay intact (CR and LF never occur inside one).
import { ProviderError } from './errors.js';

/** Default cap on one line (NDJSON record or SSE field line). */
export const MAX_LINE_BYTES = 1024 * 1024;
/** Default cap on the joined `data:` of one SSE event. */
export const MAX_SSE_EVENT_BYTES = 1024 * 1024;

export interface LineLimits {
  /** Longest accepted line in bytes, terminator excluded. Default {@link MAX_LINE_BYTES}. */
  readonly maxLineBytes?: number;
}

export interface SseLimits extends LineLimits {
  /** Largest accepted event data in bytes. Default {@link MAX_SSE_EVENT_BYTES}. */
  readonly maxEventBytes?: number;
}

const LF = 0x0a;
const CR = 0x0d;
const utf8 = new TextDecoder('utf-8');

function lineTooLong(limit: number): ProviderError {
  return new ProviderError(
    'protocol',
    `The provider sent a line longer than ${String(limit)} bytes`,
  );
}

function finishLine(fragments: readonly Buffer[]): string {
  const bytes = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
  return bytes === undefined ? '' : utf8.decode(bytes);
}

/**
 * Splits a byte stream into lines (without the line terminator); a final unterminated line is kept.
 * A line ends at CRLF, LF or a lone CR, as the SSE specification allows; a CRLF split across two
 * chunks still ends one line.
 */
export async function* decodeLines(
  body: AsyncIterable<Buffer>,
  limits: LineLimits = {},
): AsyncGenerator<string> {
  const limit = limits.maxLineBytes ?? MAX_LINE_BYTES;
  let fragments: Buffer[] = [];
  let pending = 0;
  // The previous chunk ended with CR, so an LF that opens the next chunk completes that CRLF.
  let skipLeadingLf = false;
  for await (const chunk of body) {
    let start = 0;
    if (skipLeadingLf && chunk.length > 0) {
      if (chunk[0] === LF) start = 1;
      skipLeadingLf = false;
    }
    // Next LF and CR at or after `start` (-1: none left). Each is searched again only once `start`
    // has passed it, so every byte of the chunk is scanned at most once per terminator.
    let nextLf = -2;
    let nextCr = -2;
    for (;;) {
      if (nextLf !== -1 && nextLf < start) nextLf = chunk.indexOf(LF, start);
      if (nextCr !== -1 && nextCr < start) nextCr = chunk.indexOf(CR, start);
      const index = nextLf === -1 ? nextCr : nextCr === -1 ? nextLf : Math.min(nextLf, nextCr);
      const end = index === -1 ? chunk.length : index;
      if (pending + (end - start) > limit) throw lineTooLong(limit);
      if (end > start) {
        fragments.push(chunk.subarray(start, end));
        pending += end - start;
      }
      if (index === -1) break;
      const line = finishLine(fragments);
      fragments = [];
      pending = 0;
      start = index + 1;
      if (chunk[index] === CR) {
        if (start === chunk.length) skipLeadingLf = true;
        else if (chunk[start] === LF) start += 1;
      }
      yield line;
    }
  }
  if (pending > 0) yield finishLine(fragments);
}

/** Parses each non-empty NDJSON line. */
export async function* decodeNdjson(
  body: AsyncIterable<Buffer>,
  limits: LineLimits = {},
): AsyncGenerator {
  for await (const line of decodeLines(body, limits)) {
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
export async function* decodeSse(
  body: AsyncIterable<Buffer>,
  limits: SseLimits = {},
): AsyncGenerator<SseEvent> {
  const maxEvent = limits.maxEventBytes ?? MAX_SSE_EVENT_BYTES;
  let event = '';
  let data: string[] = [];
  let dataBytes = 0;
  let hasData = false;
  for await (const line of decodeLines(body, limits)) {
    if (line === '') {
      if (hasData) yield { event: event === '' ? 'message' : event, data: data.join('\n') };
      event = '';
      data = [];
      dataBytes = 0;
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
      dataBytes += Buffer.byteLength(value, 'utf8') + 1;
      if (dataBytes > maxEvent + 1) {
        throw new ProviderError(
          'protocol',
          `The provider sent an event larger than ${String(maxEvent)} bytes`,
        );
      }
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
