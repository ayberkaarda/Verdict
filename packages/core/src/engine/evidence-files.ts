import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { EvidenceWriter } from '../browser/evidence.js';
import { realpathNative } from '../policy/path-policy.js';
import { validSegment } from '../report/evidence-names.js';

// Evidence files as front ends read them (SPEC §6, §11.1). A request names a run and an evidence
// id, never a path: the stored path of that evidence row is resolved below the evidence writer's
// canonical root and accepted only when it is a plain file inside `runs/<runId>/`, reached through
// real directories (no symlink or junction on the way), whose canonical path is the expected one.
// The open handle is checked to be that same file before a byte is read.

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** A verified evidence file. */
export interface EvidenceFile {
  readonly path: string;
  /** Relative to the run folder, `/`-separated. */
  readonly name: string;
  readonly bytes: number;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Evidence below `<dataDir>/runs/<runId>/`, resolved through the writer's canonical root. */
export class EvidenceFiles {
  private readonly dataDir: string;
  private root: Promise<string> | undefined;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private canonicalRoot(): Promise<string> {
    this.root ??= EvidenceWriter.open(this.dataDir).then((writer) => writer.root);
    return this.root;
  }

  /**
   * The plain file a stored evidence path names inside the run folder, or `null` when it is
   * missing, elsewhere, reached through a link, or not a regular file.
   */
  async locate(runId: string, stored: string): Promise<EvidenceFile | null> {
    if (!validSegment(runId) || stored.includes('\0')) return null;
    const root = await this.canonicalRoot();
    const absolute = isAbsolute(stored) ? stored : join(root, stored);
    const rel = relative(root, absolute);
    if (rel === '' || isAbsolute(rel)) return null;
    const segments = rel.split(/[\\/]/);
    if (segments[0] !== 'runs' || segments[1] !== runId || segments.length < 3) return null;
    if (!segments.every(validSegment)) return null;
    try {
      let dir = root;
      for (const segment of segments.slice(0, -1)) {
        dir = join(dir, segment);
        const info = await lstat(dir);
        if (info.isSymbolicLink() || !info.isDirectory()) return null;
      }
      const path = join(root, ...segments);
      const info = await lstat(path, { bigint: true });
      if (info.isSymbolicLink() || !info.isFile()) return null;
      // Catches redirections lstat cannot see (a reparse point that is not a link).
      if (!samePath(await realpathNative(path), path)) return null;
      return {
        path,
        name: segments.slice(2).join('/'),
        bytes: Number(info.size),
        dev: info.dev,
        ino: info.ino,
      };
    } catch {
      return null;
    }
  }

  /** Reads at most `maxBytes` of a located file; `null` when it changed since it was located. */
  async read(file: EvidenceFile, maxBytes: number): Promise<Buffer | null> {
    let handle;
    try {
      handle = await open(file.path, 'r');
    } catch {
      return null;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (opened.dev !== file.dev || opened.ino !== file.ino || !opened.isFile()) return null;
      const length = Math.min(Number(opened.size), maxBytes);
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return buffer.subarray(0, offset);
    } catch {
      return null;
    } finally {
      await handle.close();
    }
  }
}
