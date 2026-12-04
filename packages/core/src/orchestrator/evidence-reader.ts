// Reading a stored evidence file back for analysis (SPEC §6, §11.1). Evidence paths come from the
// run's own records, but the file at such a path can be replaced after capture. A read is
// therefore confined to the run's evidence directory and goes open-then-verify, like the
// EvidenceWriter: every component of the path below the canonical directory must be the entry
// its canonical path names (no link, junction or redirected component), the open handle must be
// the regular file that was checked, and no more than `maxBytes` are read from it.
// Paths are compared only after the native realpath on both sides, so a directory or file named
// in another spelling of the same location (a Windows 8.3 short name, another letter case) is
// still recognised.

import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { realpathNative } from '../policy/index.js';

/** Bytes read from one evidence file at most. */
export const EVIDENCE_READ_MAX_BYTES = 256 * 1024;

/** Equality of two canonical (realpath) paths; Windows paths compare without letter case. */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when two lstat results name the same filesystem entry. */
function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** The volume root of a path, such as `C:\`, `\\server\share\` or `/`. */
function volumeOf(input: string): string {
  return path.parse(input).root;
}

/**
 * The canonical path of `target` when it lies below the canonical `root` with no redirected
 * component between the two, else null. It walks up from `target`: each component, read without
 * following it, must be the very entry its canonical path names (a link, junction or other
 * reparse point is not), and that entry must sit in its parent's canonical directory, until a
 * parent canonicalises to `root`. Spelling differences (8.3 names, letter case) are harmless.
 */
async function canonicalBelow(root: string, target: string): Promise<string | null> {
  const canonical = await realpathNative(target);
  let current = target;
  let currentCanonical = canonical;
  for (;;) {
    const [entry, canonicalEntry] = await Promise.all([
      lstat(current, { bigint: true }),
      lstat(currentCanonical, { bigint: true }),
    ]);
    if (!sameEntry(entry, canonicalEntry)) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    const parentCanonical = await realpathNative(parent);
    if (!samePath(path.dirname(currentCanonical), parentCanonical)) return null;
    if (samePath(parentCanonical, root)) return canonical;
    current = parent;
    currentCanonical = parentCanonical;
  }
}

/**
 * The first `maxBytes` of the evidence file `file` as UTF-8, or null when it is not a regular
 * file at its own canonical path below `dir`, or it changed between the check and the open.
 */
export async function readEvidenceText(
  dir: string,
  file: string,
  maxBytes = EVIDENCE_READ_MAX_BYTES,
): Promise<string | null> {
  let handle: FileHandle | undefined;
  try {
    const root = await realpathNative(dir);
    const target = path.resolve(file);
    // Nothing is touched on another volume or share than the directory's (as named or canonical).
    const volume = volumeOf(target);
    if (!samePath(volume, volumeOf(path.resolve(dir))) && !samePath(volume, volumeOf(root))) {
      return null;
    }
    // `lstat`: a link at the target itself is refused, never followed.
    const checked = await lstat(target, { bigint: true });
    if (!checked.isFile()) return null;
    const expected = await canonicalBelow(root, target);
    if (expected === null) return null;
    const flags =
      process.platform === 'linux' ? constants.O_RDONLY | constants.O_NOFOLLOW : constants.O_RDONLY;
    handle = await open(target, flags);
    const [opened, canonical] = await Promise.all([
      handle.stat({ bigint: true }),
      realpathNative(target),
    ]);
    if (
      !opened.isFile() ||
      opened.dev !== checked.dev ||
      opened.ino !== checked.ino ||
      !samePath(canonical, expected)
    ) {
      return null;
    }
    const length = Math.max(0, Math.min(maxBytes, Number(opened.size)));
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
