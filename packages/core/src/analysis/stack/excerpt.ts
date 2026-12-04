import type { PathPolicy } from '../../policy/path-policy.js';

// Source excerpts around mapped locations (SPEC §8.3): the analyzer receives the code around each
// location (±40 lines) instead of whole files. Read through PathPolicy and redacted.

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
  const lines = content.split(/\r?\n|\r/);
  if (line < 1 || line > lines.length) return null;
  const startLine = Math.max(1, line - radius);
  const endLine = Math.min(lines.length, line + radius);
  return {
    file,
    startLine,
    endLine,
    focusLine: line,
    text: redact(lines.slice(startLine - 1, endLine).join('\n')),
  };
}
