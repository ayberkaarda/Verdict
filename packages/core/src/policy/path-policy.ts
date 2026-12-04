// PathPolicy (SPEC §4.4): the only way packages/core reads project files.
//
// Every read resolves the candidate against the canonical workspace root, canonicalises it with
// the native realpath (which also yields the on-disk case) and refuses anything that does not land
// inside the root. The file is then opened and the handle's identity (dev + ino) is compared with
// the identity recorded at check time, so a path swapped for a link between check and open is
// refused. All reads go through the verified handle, never through the pathname again.

import { constants, realpath as realpathCallback, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { PolicyViolationError } from './errors.js';

/** Default cap for a single read through the policy. */
export const DEFAULT_MAX_READ_BYTES = 10 * 1024 * 1024;

/** Canonicalises with the OS (`realpath(3)` / `GetFinalPathNameByHandleW`), never the JS walker. */
export function realpathNative(input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    realpathCallback.native(input, (error, resolved) => {
      if (error) reject(error);
      else resolve(resolved);
    });
  });
}

/** True if `candidate` equals `root` or lies below it. Both must be canonical; ordinal comparison. */
export function isInsideRoot(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

export interface PathPolicyOptions {
  /**
   * Runs after the path check and before the file is opened. Exists so tests can swap the file
   * in exactly that window; production code never sets it.
   */
  readonly beforeOpen?: (canonicalPath: string) => Promise<void> | void;
}

export interface ReadOptions {
  /** Refuse files larger than this many bytes. Default {@link DEFAULT_MAX_READ_BYTES}. */
  readonly maxBytes?: number;
}

export type DirectoryEntryKind = 'file' | 'directory' | 'symlink' | 'other';

export interface DirectoryEntry {
  readonly name: string;
  readonly kind: DirectoryEntryKind;
}

/** A file opened through the policy and verified to be the file that passed the check. */
export interface VerifiedFile {
  readonly path: string;
  readonly handle: FileHandle;
  readonly size: number;
}

export class PathPolicy {
  /** Canonical workspace root. */
  readonly root: string;
  private readonly options: PathPolicyOptions;

  private constructor(root: string, options: PathPolicyOptions) {
    this.root = root;
    this.options = options;
  }

  /** Canonicalises `root` once; the root must exist and be a directory. */
  static async create(root: string, options: PathPolicyOptions = {}): Promise<PathPolicy> {
    if (!path.isAbsolute(root)) {
      throw new PolicyViolationError('invalid_path', 'workspace root must be an absolute path');
    }
    const canonical = await realpathNative(root);
    const info = await stat(canonical);
    if (!info.isDirectory()) {
      throw new PolicyViolationError('not_a_directory', 'workspace root is not a directory');
    }
    return new PathPolicy(canonical, options);
  }

  /** True if an already canonical path lies inside the workspace. */
  contains(canonicalPath: string): boolean {
    return isInsideRoot(this.root, canonicalPath);
  }

  /** Workspace-relative form of a canonical path inside the root, with forward slashes. */
  relative(canonicalPath: string): string {
    return path.relative(this.root, canonicalPath).split(path.sep).join('/');
  }

  /**
   * Resolves `input` (absolute, or relative to the root) to its canonical path and refuses it
   * unless it lies inside the root. Filesystem errors such as `ENOENT` propagate unchanged.
   */
  async resolve(input: string): Promise<string> {
    if (input.includes('\0')) {
      throw new PolicyViolationError('invalid_path', 'path contains a NUL character');
    }
    const candidate = path.resolve(this.root, input);
    const canonical = await realpathNative(candidate);
    if (!this.contains(canonical)) {
      throw new PolicyViolationError('outside_workspace', 'path resolves outside the workspace');
    }
    return canonical;
  }

  /** Resolves a directory inside the workspace. */
  async resolveDirectory(input: string): Promise<string> {
    const canonical = await this.resolve(input);
    const info = await stat(canonical);
    if (!info.isDirectory()) {
      throw new PolicyViolationError('not_a_directory', 'path is not a directory');
    }
    return canonical;
  }

  /** True if `input` resolves to an existing file or directory inside the workspace. */
  async exists(input: string): Promise<boolean> {
    try {
      await this.resolve(input);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /**
   * Opens a regular file inside the workspace and verifies the handle against the checked path.
   * The caller must close the returned handle.
   */
  async open(input: string): Promise<VerifiedFile> {
    const canonical = await this.resolve(input);
    // `lstat`: the canonical path has no links, so a link here means it was swapped already.
    const checked = await lstat(canonical, { bigint: true });
    if (!checked.isFile()) {
      throw new PolicyViolationError('not_a_file', 'path is not a regular file');
    }
    await this.options.beforeOpen?.(canonical);

    const flags =
      process.platform === 'linux' ? constants.O_RDONLY | constants.O_NOFOLLOW : constants.O_RDONLY;
    let handle: FileHandle;
    try {
      handle = await open(canonical, flags);
    } catch (error) {
      if (isErrorCode(error, 'ELOOP')) {
        throw new PolicyViolationError('file_swapped', 'file was replaced by a link before open', {
          cause: error,
        });
      }
      throw error;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (!sameFile(checked, opened) || !opened.isFile()) {
        throw new PolicyViolationError(
          'file_swapped',
          'file changed between the path check and open; read refused',
        );
      }
      return { path: canonical, handle, size: Number(opened.size) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /** Reads a workspace file through a verified handle. */
  async readBytes(input: string, options: ReadOptions = {}): Promise<Buffer> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_READ_BYTES;
    const file = await this.open(input);
    try {
      if (file.size > maxBytes) {
        throw new PolicyViolationError('file_too_large', `file exceeds ${String(maxBytes)} bytes`);
      }
      const data = await file.handle.readFile();
      if (data.length > maxBytes) {
        throw new PolicyViolationError('file_too_large', `file exceeds ${String(maxBytes)} bytes`);
      }
      return data;
    } finally {
      await file.handle.close();
    }
  }

  /** Reads a workspace file as UTF-8 text through a verified handle. */
  async readFile(input: string, options: ReadOptions = {}): Promise<string> {
    return (await this.readBytes(input, options)).toString('utf8');
  }

  /** Lists a workspace directory. Entries are not followed; read them through {@link open}. */
  async readDir(input: string): Promise<DirectoryEntry[]> {
    const canonical = await this.resolveDirectory(input);
    const entries = await readdir(canonical, { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      kind: entry.isSymbolicLink()
        ? 'symlink'
        : entry.isDirectory()
          ? 'directory'
          : entry.isFile()
            ? 'file'
            : 'other',
    }));
  }

  /** Names of the files and directories in a workspace directory (links excluded). */
  async listDir(input: string): Promise<string[]> {
    const entries = await this.readDir(input);
    return entries
      .filter((entry) => entry.kind === 'file' || entry.kind === 'directory')
      .map((entry) => entry.name);
  }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function isMissing(error: unknown): boolean {
  return isErrorCode(error, 'ENOENT') || isErrorCode(error, 'ENOTDIR');
}
