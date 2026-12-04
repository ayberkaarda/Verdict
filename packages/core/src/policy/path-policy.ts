// PathPolicy (SPEC §4.4): the only way packages/core reads project files.
//
// Every read resolves the candidate against the canonical workspace root, canonicalises it with
// the native realpath (which also yields the on-disk case) and refuses anything that does not land
// inside the root. The file is then opened and the handle's identity (dev + ino) is compared with
// the identity recorded at check time, so a path swapped for a link between check and open is
// refused. All reads go through the verified handle, never through the pathname again.
//
// On Windows nothing reaches the filesystem before the path's syntax is checked: device namespace
// paths (`\\?\`, `\\.\`, `\??\`) are refused, and so is a UNC authority (or drive) other than the
// root's, so an outside path can never start an SMB connection. Links on the way are read with
// lstat/readlink, and one whose target is remote is refused before realpath would follow it.

import { constants, realpath as realpathCallback, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, readlink, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { PolicyViolationError } from './errors.js';

/** Default cap for a single read through the policy. */
export const DEFAULT_MAX_READ_BYTES = 10 * 1024 * 1024;

/** Links followed while checking a path for remote targets. */
const MAX_LINK_HOPS = 32;

/** `\\?\`, `\\.\`, `//?/`, `//./` and the NT `\??\` prefix. */
const DEVICE_NAMESPACE = /^(?:[\\/]{2}[?.](?:[\\/]|$)|\\\?\?\\)/;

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

/** True for a Win32 device namespace path such as `\\?\C:\x` or `\\.\pipe\x`. */
export function isDeviceNamespacePath(input: string): boolean {
  return DEVICE_NAMESPACE.test(input);
}

/** `\\server\share` (lower case) of a UNC path, or `undefined` for a drive path. */
function uncAuthority(input: string): string | undefined {
  const match = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/.exec(input);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return `\\\\${match[1]}\\${match[2]}`.toLowerCase();
}

function driveOf(input: string): string | undefined {
  return /^([A-Za-z]):/.exec(input)?.[1]?.toUpperCase();
}

/** Where a path lives, for comparison with the root before any filesystem access. */
function locationOf(input: string): string | undefined {
  const unc = uncAuthority(input);
  if (unc !== undefined) return unc;
  const drive = driveOf(input);
  return drive === undefined ? undefined : `${drive}:`;
}

/** Strips the NT and Win32 file namespace prefixes readlink may return. */
function plainLinkTarget(target: string): string {
  if (/^(?:\\\?\?\\|\\\\\?\\)UNC\\/i.test(target)) return `\\\\${target.slice(8)}`;
  if (/^(?:\\\?\?\\|\\\\\?\\)[A-Za-z]:/.test(target)) return target.slice(4);
  return target;
}

export interface PathPolicyOptions {
  /**
   * Runs after the path check and before the file (or directory) is opened. Exists so tests can
   * swap the entry in exactly that window; production code never sets it.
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
    if (process.platform === 'win32' && isDeviceNamespacePath(root)) {
      throw new PolicyViolationError('invalid_path', 'workspace root uses a device namespace path');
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
    if (process.platform === 'win32') await this.checkWindowsPath(input, candidate);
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

  /**
   * Lists a workspace directory through an opened directory handle whose identity is verified
   * against the checked path, before and after enumeration. Entries are not followed; read them
   * through {@link open}.
   */
  async readDir(input: string): Promise<DirectoryEntry[]> {
    const canonical = await this.resolveDirectory(input);
    const checked = await lstat(canonical, { bigint: true });
    if (!checked.isDirectory()) {
      throw new PolicyViolationError('file_swapped', 'directory changed during the path check');
    }
    await this.options.beforeOpen?.(canonical);

    const directory = await opendir(canonical);
    const entries: DirectoryEntry[] = [];
    let iterated = false;
    try {
      // The opened directory must still be the one that was checked, at the canonical path.
      await this.assertSameDirectory(canonical, checked);
      iterated = true;
      for await (const entry of directory) {
        entries.push({
          name: entry.name,
          kind: entry.isSymbolicLink()
            ? 'symlink'
            : entry.isDirectory()
              ? 'directory'
              : entry.isFile()
                ? 'file'
                : 'other',
        });
      }
    } finally {
      // `for await` closes the directory itself once it ran.
      if (!iterated) await directory.close();
    }
    await this.assertSameDirectory(canonical, checked);
    return entries;
  }

  /** Names of the files and directories in a workspace directory (links excluded). */
  async listDir(input: string): Promise<string[]> {
    const entries = await this.readDir(input);
    return entries
      .filter((entry) => entry.kind === 'file' || entry.kind === 'directory')
      .map((entry) => entry.name);
  }

  private async assertSameDirectory(canonical: string, checked: BigIntStats): Promise<void> {
    const swapped = (cause?: unknown): PolicyViolationError =>
      new PolicyViolationError(
        'file_swapped',
        'directory changed between the path check and enumeration; listing refused',
        cause === undefined ? undefined : { cause },
      );
    let now: BigIntStats;
    let again: string;
    try {
      now = await lstat(canonical, { bigint: true });
      again = await realpathNative(canonical);
    } catch (error) {
      throw swapped(error);
    }
    if (!now.isDirectory() || !sameFile(checked, now) || again !== canonical) throw swapped();
  }

  /**
   * Windows checks made before realpath touches anything: no device namespace, no other UNC
   * authority or drive than the root's, and no link on the way whose target is remote.
   */
  private async checkWindowsPath(input: string, candidate: string): Promise<void> {
    if (isDeviceNamespacePath(input) || isDeviceNamespacePath(candidate)) {
      throw new PolicyViolationError('invalid_path', 'device namespace paths are not accepted');
    }
    const home = locationOf(this.root);
    if (locationOf(candidate) !== home) {
      throw new PolicyViolationError('outside_workspace', 'path is on another drive or share');
    }
    await this.checkLinks(candidate, home);
  }

  /** Walks `candidate` with lstat and readlink, following local links only. */
  private async checkLinks(candidate: string, home: string | undefined): Promise<void> {
    let pending = candidate;
    for (let hop = 0; hop <= MAX_LINK_HOPS; hop += 1) {
      const next = await this.firstLink(pending);
      if (next === undefined) return;
      const target = plainLinkTarget(next.target);
      if (isDeviceNamespacePath(target) || uncAuthority(target) !== undefined) {
        throw new PolicyViolationError('outside_workspace', 'a link on the path points to a remote target');
      }
      const resolved = path.win32.resolve(path.win32.dirname(next.link), target);
      if (locationOf(resolved) !== home) {
        throw new PolicyViolationError('outside_workspace', 'a link on the path leaves the drive');
      }
      pending = path.win32.join(resolved, next.rest);
    }
    throw new PolicyViolationError('invalid_path', 'too many links on the path');
  }

  /** The first link on `candidate` below the root (or below the drive, if outside the root). */
  private async firstLink(
    candidate: string,
  ): Promise<{ link: string; target: string; rest: string } | undefined> {
    const rootLower = this.root.toLowerCase();
    const lower = candidate.toLowerCase();
    const prefix = rootLower.endsWith('\\') ? rootLower : `${rootLower}\\`;
    const start =
      lower === rootLower ? candidate.length : lower.startsWith(prefix) ? this.root.length : 0;
    const parsed = path.win32.parse(candidate);
    let current = start === 0 ? parsed.root : candidate.slice(0, start);
    const parts = candidate
      .slice(start === 0 ? parsed.root.length : start)
      .split('\\')
      .filter((part) => part.length > 0);
    for (let index = 0; index < parts.length; index += 1) {
      current = path.win32.join(current, parts[index] ?? '');
      let info;
      try {
        info = await lstat(current);
      } catch {
        // Missing components are reported by realpath with the usual filesystem error.
        return undefined;
      }
      if (!info.isSymbolicLink()) continue;
      return {
        link: current,
        target: await readlink(current),
        rest: parts.slice(index + 1).join('\\'),
      };
    }
    return undefined;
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
