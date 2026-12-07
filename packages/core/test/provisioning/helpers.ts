import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostToolName } from '@verdict/shared';
import { INSTALL_MARKER, resolveBrowserLocation } from '../../src/provisioning/index.js';
import type { BrowserInstaller } from '../../src/provisioning/index.js';

export function tempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A file the host PATH lookup accepts as `tool` on this platform (never executed in tests). */
export function fakeTool(dir: string, tool: HostToolName): string {
  mkdirSync(dir, { recursive: true });
  const windowsName = tool === 'node' || tool === 'bun' ? `${tool}.exe` : `${tool}.cmd`;
  const file = join(dir, process.platform === 'win32' ? windowsName : tool);
  writeFileSync(file, '');
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

export function pathOf(...entries: string[]): NodeJS.ProcessEnv {
  return {
    PATH: entries.join(process.platform === 'win32' ? ';' : ':'),
    ...(process.platform === 'win32' ? { PATHEXT: '.COM;.EXE;.BAT;.CMD' } : {}),
  };
}

/** Writes the pinned build as Playwright leaves it: the executable, then the marker. */
export function writeBuild(appDataDir: string, complete = true): string {
  const location = resolveBrowserLocation({ appDataDir, env: {} });
  if (location.executablePath === undefined) throw new Error('no build for this platform');
  mkdirSync(join(location.executablePath, '..'), { recursive: true });
  writeFileSync(location.executablePath, '');
  if (complete) writeFileSync(join(location.buildDir, INSTALL_MARKER), '');
  return location.buildDir;
}

/** An installer that reports `steps` download updates, then writes a complete build. */
export function fakeInstaller(appDataDir: string, steps = 5, total = 1_000): BrowserInstaller {
  return async ({ report, signal }) => {
    report({ phase: 'resolving', bytes: 0, total: null });
    for (let step = 1; step <= steps; step += 1) {
      if (signal.aborted) throw new Error('aborted');
      report({ phase: 'downloading', bytes: Math.round((total * step) / steps), total });
      await Promise.resolve();
    }
    report({ phase: 'extracting', bytes: total, total });
    writeBuild(appDataDir);
  };
}

/** An installer that writes a partial build and waits until it is aborted. */
export function hangingInstaller(appDataDir: string): BrowserInstaller {
  return ({ report, signal, stagingDir }) =>
    new Promise<void>((_resolve, reject) => {
      report({ phase: 'downloading', bytes: 10, total: 100 });
      writeBuild(appDataDir, false);
      writeFileSync(join(stagingDir, 'chrome-headless-shell.zip'), 'partial');
      signal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      });
    });
}
