/**
 * A unified diff split into files, hunks and numbered lines for the patch view. Display only: the
 * critic verified the patch in the engine (SPEC §8.5); nothing here applies it.
 */
export type DiffLineKind = 'context' | 'add' | 'del' | 'note';

export interface DiffLine {
  kind: DiffLineKind;
  /** Line number in the old file; `null` for added lines and notes. */
  oldLine: number | null;
  /** Line number in the new file; `null` for removed lines and notes. */
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  /** Path from the `+++` header (or `---` when the new side is missing), `a/` `b/` stripped. */
  path: string;
  hunks: DiffHunk[];
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

function stripPrefix(path: string): string {
  const clean = path.split('\t')[0]?.trim() ?? path;
  return clean.replace(/^[ab]\//, '');
}

/** Parses a unified diff; text outside a file or hunk is ignored. */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let oldPath: string | undefined;

  for (const raw of diff.replace(/\r\n/g, '\n').split('\n')) {
    if (raw.startsWith('--- ')) {
      oldPath = stripPrefix(raw.slice(4));
      hunk = undefined;
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const next = stripPrefix(raw.slice(4));
      file = { path: next === '/dev/null' ? (oldPath ?? next) : next, hunks: [] };
      files.push(file);
      hunk = undefined;
      continue;
    }
    const match = HUNK.exec(raw);
    if (match !== null) {
      if (file === undefined) {
        file = { path: oldPath ?? 'patch', hunks: [] };
        files.push(file);
      }
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (hunk === undefined) {
      continue;
    }
    if (raw.startsWith('+')) {
      hunk.lines.push({ kind: 'add', oldLine: null, newLine, text: raw.slice(1) });
      newLine += 1;
    } else if (raw.startsWith('-')) {
      hunk.lines.push({ kind: 'del', oldLine, newLine: null, text: raw.slice(1) });
      oldLine += 1;
    } else if (raw.startsWith('\\')) {
      hunk.lines.push({ kind: 'note', oldLine: null, newLine: null, text: raw.slice(1).trim() });
    } else if (raw.startsWith(' ') || raw === '') {
      hunk.lines.push({ kind: 'context', oldLine, newLine, text: raw.slice(1) });
      oldLine += 1;
      newLine += 1;
    }
  }
  // A trailing empty line after the last hunk is the diff's final newline, not context.
  for (const entry of files) {
    const last = entry.hunks.at(-1);
    const tail = last?.lines.at(-1);
    if (last !== undefined && tail?.kind === 'context' && tail.text === '') {
      last.lines.pop();
    }
  }
  return files;
}

/** Added and removed line counts of a parsed diff. */
export function diffStats(files: readonly DiffFile[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const file of files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === 'add') {
          added += 1;
        } else if (line.kind === 'del') {
          removed += 1;
        }
      }
    }
  }
  return { added, removed };
}
