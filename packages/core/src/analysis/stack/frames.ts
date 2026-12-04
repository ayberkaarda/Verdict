// V8 stack frame parsing (SPEC §8.3). Chromium page errors and Node stack traces share the V8
// format: one `    at <function> (<location>)` or `    at <location>` line per frame.

/** One parsed frame. `line` and `column` are 1-based, as V8 prints them. */
export interface StackFrame {
  /** Function name without `async ` / `new ` prefixes; `null` for anonymous top-level frames. */
  readonly functionName: string | null;
  /** The frame location as printed: a URL, a `file:` URL or a filesystem path. */
  readonly location: string;
  readonly line: number;
  readonly column: number;
}

const FRAME_LINE = /^\s*at\s+(.+?)\s*$/;
const POSITION = /^(.*):(\d+):(\d+)$/;

/** True for a line that looks like a V8 frame (`    at ...`). */
export function isFrameLine(line: string): boolean {
  return FRAME_LINE.test(line);
}

/**
 * Splits a frame body into its function name and location. The location is the last balanced
 * parenthesised group at the end of the body, so paths such as `C:\Program Files (x86)\...` stay
 * whole.
 */
function splitFrameBody(body: string): { functionName: string | null; location: string } {
  if (!body.endsWith(')')) return { functionName: null, location: body };
  let depth = 0;
  for (let index = body.length - 1; index >= 0; index -= 1) {
    const char = body[index];
    if (char === ')') depth += 1;
    else if (char === '(') {
      depth -= 1;
      if (depth === 0) {
        const name = body.slice(0, index).trim();
        return { functionName: name === '' ? null : name, location: body.slice(index + 1, -1) };
      }
    }
  }
  return { functionName: null, location: body };
}

function cleanFunctionName(name: string | null): string | null {
  if (name === null) return null;
  const cleaned = name.replace(/^(?:async\s+)?(?:new\s+)?/, '').trim();
  return cleaned === '' || cleaned === '<anonymous>' ? null : cleaned;
}

/** Parses one frame line; `null` for non-frames and frames without a usable position. */
export function parseFrameLine(line: string): StackFrame | null {
  const match = FRAME_LINE.exec(line);
  const body = match?.[1];
  if (body === undefined) return null;
  const { functionName, location } = splitFrameBody(body);
  // `eval at ...` frames carry two nested positions; neither points at a source file.
  if (location.startsWith('eval at ') || location.includes(', <anonymous>')) return null;
  const position = POSITION.exec(location);
  const file = position?.[1];
  const lineText = position?.[2];
  const columnText = position?.[3];
  if (file === undefined || lineText === undefined || columnText === undefined) return null;
  if (file === '' || file === '<anonymous>' || file === 'native' || file.startsWith('node:')) {
    return null;
  }
  const lineNumber = Number(lineText);
  const columnNumber = Number(columnText);
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return null;
  if (!Number.isSafeInteger(columnNumber) || columnNumber < 1) return null;
  return {
    functionName: cleanFunctionName(functionName),
    location: file,
    line: lineNumber,
    column: columnNumber,
  };
}

/** Parses every frame in a stack text (other lines, such as the message, are ignored). */
export function parseV8Frames(text: string): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const line of text.split(/\r?\n|\r/)) {
    const frame = parseFrameLine(line);
    if (frame !== null) frames.push(frame);
  }
  return frames;
}
