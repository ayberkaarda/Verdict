// Reading a stored evidence file back for analysis (SPEC §6, §11.1). Evidence paths come from the
// run's own records, but the file at such a path can be replaced after capture. A read is
// therefore confined to the run's evidence directory and goes open-then-verify, like the
// EvidenceWriter: the path must resolve to itself below the canonical directory (no link,
// junction or redirected component), the open handle must be the regular file that was checked,
// and no more than `maxBytes` are read from it.

import { constants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { realpathNative } from '../policy/index.js';

/** Bytes read from one evidence file at most. */
export const EVIDENCE_READ_MAX_BYTES = 256 * 1024;

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function below(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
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
    if (!below(root, target)) return null;
    // `lstat`: a link at the target itself is refused, never followed.
    const checked = await lstat(target, { bigint: true });
    if (!checked.isFile()) return null;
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
      !samePath(canonical, target) ||
      !below(root, canonical)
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
