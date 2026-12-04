// Platform selection for the process table and the teardown signaller (SPEC §4.5).

import { execFile } from 'node:child_process';
import path from 'node:path';
import { windowsSystemRoot } from '../policy/command-line.js';
import { LinuxProcessTable } from './linux-process-table.js';
import type { ProcessSignaller, ProcessTable } from './types.js';
import { WindowsProcessTable } from './windows-process-table.js';

export function createProcessTable(platform: NodeJS.Platform = process.platform): ProcessTable {
  if (platform === 'win32') return new WindowsProcessTable();
  if (platform === 'linux') return new LinuxProcessTable();
  throw new Error(`process supervision is not supported on ${platform}`);
}

/** `%SystemRoot%\System32\taskkill.exe`. */
export function taskkillExe(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(windowsSystemRoot(env), 'System32', 'taskkill.exe');
}

/** Signals real processes. ESRCH (already gone) is not an error during teardown. */
export const systemSignaller: ProcessSignaller = {
  killTree(pid) {
    return new Promise((resolve) => {
      execFile(
        taskkillExe(),
        ['/pid', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 10_000 },
        () => {
          // taskkill exits non-zero when part of the tree is already gone; teardown verifies.
          resolve();
        },
      );
    });
  },
  kill(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  },
  killGroup(pgid, signal) {
    try {
      process.kill(-pgid, signal);
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  },
};

function isGone(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH';
}
