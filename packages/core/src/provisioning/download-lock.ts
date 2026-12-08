// One browser download per app data directory, across engine processes: a lock file holds the
// downloading process id. Leftovers of a download (its staging folder, an unmarked build) are
// removed only by the lock holder, or at start-up when no live process holds the lock.

import { open, readFile, readdir, rm, unlink } from 'node:fs/promises';
import path from 'node:path';

const LOCK_FILE = 'browser-download.lock';
const STAGING_PREFIX = 'browser-download-';

export function downloadLockPath(appDataDir: string): string {
  return path.join(appDataDir, LOCK_FILE);
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function isLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return errorCode(error) === 'EPERM';
  }
}

/** The process id in the lock file, when the file exists and names a live process. */
export async function liveLockHolder(appDataDir: string): Promise<number | undefined> {
  let text: string;
  try {
    text = await readFile(downloadLockPath(appDataDir), 'utf8');
  } catch {
    return undefined;
  }
  const pid = Number.parseInt(text.trim(), 10);
  return Number.isSafeInteger(pid) && pid > 0 && isLive(pid) ? pid : undefined;
}

/**
 * Takes the download lock; resolves to its release, or `null` while another live process holds
 * it. A lock left by a process that is gone is taken over.
 */
export async function acquireDownloadLock(
  appDataDir: string,
): Promise<(() => Promise<void>) | null> {
  const file = downloadLockPath(appDataDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(file, 'wx', 0o600);
      try {
        await handle.writeFile(String(process.pid), 'utf8');
      } finally {
        await handle.close();
      }
      return () => unlink(file).catch(() => undefined);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    if ((await liveLockHolder(appDataDir)) !== undefined) return null;
    await unlink(file).catch(() => undefined);
  }
  return null;
}

/**
 * Removes the staging folders of interrupted downloads, and runs `extra` (more leftovers),
 * unless a live process holds the lock (its download is still running). Returns whether a
 * sweep was made.
 */
export async function sweepStaleDownloads(
  appDataDir: string,
  extra: () => Promise<void> = () => Promise.resolve(),
): Promise<boolean> {
  const release = await acquireDownloadLock(appDataDir).catch(() => null);
  if (release === null) return false;
  try {
    let entries;
    try {
      entries = await readdir(appDataDir, { withFileTypes: true });
    } catch {
      return true;
    }
    await extra();
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith(STAGING_PREFIX)) {
        await rm(path.join(appDataDir, entry.name), { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }
    return true;
  } finally {
    await release();
  }
}
