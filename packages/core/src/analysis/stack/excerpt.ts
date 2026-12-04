import type { PathPolicy } from '../../policy/path-policy.js';

// Source excerpts around mapped locations (SPEC §8.3): the analyzer receives the code around each
// location (±40 lines) instead of whole files. Read through PathPolicy and redacted.
//
// Redaction runs over the whole file before the window is cut: a multiline secret (a private key)
// whose opening marker lies above the window would otherwise reach the analyzer unrecognised.
// Masks that swallow line breaks are realigned so every excerpt line keeps its original number.

export const EXCERPT_RADIUS = 40;
/** Source files larger than this are not excerpted. */
export const MAX_EXCERPT_SOURCE_BYTES = 2 * 1024 * 1024;

export interface SourceExcerpt {
  /** Workspace-relative path. */
  readonly file: string;
  /** 1-based, inclusive. */
  readonly startLine: number;
  readonly endLine: number;
  /** The mapped line the excerpt is centred on. */
  readonly focusLine: number;
  /** Redacted source text of lines `startLine..endLine`. */
  readonly text: string;
}

const LINE_BREAK = /\r?\n|\r/;
const MARKER = /\[REDACTED(?::[^\]\r\n]*)?\]/;

/** Reads the lines around `line` of a workspace file; `null` when the file cannot be read. */
export async function readSourceExcerpt(
  policy: PathPolicy,
  file: string,
  line: number,
  redact: (text: string) => string,
  radius = EXCERPT_RADIUS,
): Promise<SourceExcerpt | null> {
  let content: string;
  try {
    content = await policy.readFile(file, { maxBytes: MAX_EXCERPT_SOURCE_BYTES });
  } catch {
    return null;
  }
  const lines = content.split(LINE_BREAK);
  if (line < 1 || line > lines.length) return null;
  const startLine = Math.max(1, line - radius);
  const endLine = Math.min(lines.length, line + radius);
  const redacted = redactLines(lines, redact);
  if (redacted === null) return null;
  return {
    file,
    startLine,
    endLine,
    focusLine: line,
    text: redacted.slice(startLine - 1, endLine).join('\n'),
  };
}

/**
 * Redacts the whole file and returns one redacted line per original line. A mask spanning several
 * lines is shown on its first line; the lines it swallowed are emitted empty. `null` when the
 * redacted text cannot be aligned with the original (the excerpt is then withheld).
 */
function redactLines(original: string[], redact: (text: string) => string): string[] | null {
  const redacted = redact(original.join('\n')).split(LINE_BREAK);
  // Masks contain no line break: equal counts mean no mask crossed a line, so lines map 1:1.
  if (redacted.length === original.length) return redacted;
  if (redacted.length > original.length) return null;

  const output: string[] = [];
  let index = 0;
  for (let row = 0; row < redacted.length; row++) {
    const text = redacted[row] ?? '';
    const pieces = text.split(MARKER);
    const spare = original.length - index - (redacted.length - row);
    let span = -1;
    if (pieces.length === 1) {
      if (original[index] === text) span = 0;
    } else {
      for (let extra = 0; extra <= spare; extra++) {
        if (!covers(pieces, original, index, extra)) continue;
        const next = index + extra + 1;
        const following = redacted[row + 1];
        const fits =
          following === undefined
            ? next === original.length
            : (original[next] ?? '').startsWith(following.split(MARKER)[0] ?? '') &&
              (MARKER.test(following) || original[next] === following);
        if (fits) {
          span = extra;
          break;
        }
      }
    }
    if (span < 0) return null;
    output.push(text);
    for (let skipped = 0; skipped < span; skipped++) output.push('');
    index += span + 1;
  }
  return index === original.length ? output : null;
}

/** Whether original lines `from..from+extra`, masks aside, consist of the literal `pieces`. */
function covers(pieces: string[], original: string[], from: number, extra: number): boolean {
  const first = pieces[0] ?? '';
  const last = pieces.at(-1) ?? '';
  if (!(original[from] ?? '').startsWith(first)) return false;
  if (!(original[from + extra] ?? '').endsWith(last)) return false;
  const joined = original.slice(from, from + extra + 1).join('\n');
  if (joined.length < first.length + last.length) return false;
  let cursor = first.length;
  const limit = joined.length - last.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = joined.indexOf(piece, cursor);
    if (found < 0 || found + piece.length > limit) return false;
    cursor = found + piece.length;
  }
  return true;
}
