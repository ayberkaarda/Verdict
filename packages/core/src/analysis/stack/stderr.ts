import { isFrameLine, parseFrameLine, type StackFrame } from './frames.js';

// Stack traces logged by a service (SPEC §8.3). The ring buffer holds individual redacted lines;
// a logged stack is a run of frame lines, preceded by its message line and, often, by a line the
// error handler wrote naming the request (`Unhandled error on GET /api/report`).

/** The subset of a ring buffer entry this module reads (`OutputLine` satisfies it). */
export interface LoggedLine {
  readonly line: string;
  /** Epoch milliseconds when the line was stored. */
  readonly at: number;
  readonly stream?: 'stdout' | 'stderr';
}

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface RequestLine {
  readonly method: HttpMethod;
  /** Path without query string or fragment. */
  readonly path: string;
}

/** One stack trace found in a service's output. */
export interface LoggedStack {
  /** Time of the message line (or of the first frame when there is none). */
  readonly at: number;
  /** The error message line, e.g. `Error: report generation failed`. */
  readonly message: string;
  /** The request the stack was logged for, when a nearby line names one. */
  readonly request: RequestLine | null;
  readonly frames: readonly StackFrame[];
  /** The raw lines of the stack (context, message and frames), already redacted upstream. */
  readonly lines: readonly string[];
}

/** Lines above the message searched for a request line. */
const CONTEXT_LINES = 3;
const REQUEST_LINE = /\b(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s+(\/[^\s"'`<>]*)/;

/** Normalises a URL path for comparison: no query or fragment, percent-decoded where valid. */
export function normalisePath(path: string): string {
  const bare = path.replace(/[?#].*$/, '');
  let decoded = bare;
  try {
    decoded = decodeURI(bare);
  } catch {
    // Keep the raw form of a malformed escape.
  }
  return decoded.length > 1 ? decoded.replace(/\/+$/, '') : decoded;
}

/** Finds an HTTP method and path in a line such as `Unhandled error on GET /api/report`. */
export function findRequestLine(text: string): RequestLine | null {
  const match = REQUEST_LINE.exec(text);
  const method = match?.[1];
  const path = match?.[2];
  if (method === undefined || path === undefined) return null;
  return { method: method as HttpMethod, path: normalisePath(path) };
}

interface Block {
  readonly start: number;
  readonly end: number;
}

/** Finds runs of consecutive frame lines. */
function frameBlocks(lines: readonly LoggedLine[]): Block[] {
  const blocks: Block[] = [];
  let start = -1;
  for (let index = 0; index <= lines.length; index += 1) {
    const entry = lines[index];
    const isFrame = entry !== undefined && isFrameLine(entry.line);
    if (isFrame && start < 0) start = index;
    if (!isFrame && start >= 0) {
      blocks.push({ start, end: index });
      start = -1;
    }
  }
  return blocks;
}

/**
 * Extracts the stack traces of a service's output, oldest first. Only `stderr` lines are read
 * when the lines carry a stream. A nested block introduced by an indented line (`[cause]: ...`)
 * directly after a stack is folded into that stack.
 */
export function extractLoggedStacks(input: readonly LoggedLine[]): LoggedStack[] {
  const lines = input.filter((entry) => entry.stream === undefined || entry.stream === 'stderr');
  const stacks: {
    at: number;
    message: string;
    request: RequestLine | null;
    frames: StackFrame[];
    lines: string[];
    end: number;
  }[] = [];
  for (const block of frameBlocks(lines)) {
    const frames: StackFrame[] = [];
    for (let index = block.start; index < block.end; index += 1) {
      const frame = parseFrameLine(lines[index]?.line ?? '');
      if (frame !== null) frames.push(frame);
    }
    const previous = stacks.at(-1);
    const messageIndex = block.start - 1;
    const messageEntry = lines[messageIndex];
    const message = messageEntry?.line ?? '';
    if (previous?.end === messageIndex && /^\s+\S/.test(message)) {
      previous.frames.push(...frames);
      for (let index = messageIndex; index < block.end; index += 1) {
        previous.lines.push(lines[index]?.line ?? '');
      }
      previous.end = block.end;
      continue;
    }
    // Context: up to CONTEXT_LINES lines above the message, never crossing an earlier stack.
    const floor = Math.max(previous?.end ?? 0, messageIndex - CONTEXT_LINES, 0);
    const contextStart = messageEntry === undefined ? block.start : Math.max(floor, 0);
    const raw: string[] = [];
    for (let index = contextStart; index < block.end; index += 1)
      raw.push(lines[index]?.line ?? '');
    let request: RequestLine | null = null;
    for (let index = messageIndex; index >= contextStart && request === null; index -= 1) {
      request = findRequestLine(lines[index]?.line ?? '');
    }
    stacks.push({
      at: messageEntry?.at ?? lines[block.start]?.at ?? 0,
      message: message.trim(),
      request,
      frames,
      lines: raw,
      end: block.end,
    });
  }
  return stacks.map(({ at, message, request, frames, lines: stackLines }) => ({
    at,
    message,
    request,
    frames,
    lines: stackLines,
  }));
}
