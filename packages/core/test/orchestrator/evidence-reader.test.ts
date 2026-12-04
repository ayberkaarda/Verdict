// Stored evidence is read back only below the run's evidence directory, through a handle verified
// against the checked path, and never beyond the read cap.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readEvidenceText } from '../../src/orchestrator/evidence-reader.js';

let base: string;
let runDir: string;
let outside: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'verdict-evidence-read-'));
  runDir = join(base, 'runs', 'run-1');
  outside = join(base, 'outside');
  mkdirSync(join(runDir, 'smoke-report'), { recursive: true });
  mkdirSync(outside);
});

/** The Windows 8.3 short form of an existing path (the path itself when the volume has none). */
function shortPath(longPath: string): string {
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${longPath}") do @echo %~sI"`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
  });
  return result.stdout.trim();
}

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('readEvidenceText', () => {
  it('reads a stored file below the run directory', async () => {
    const file = join(runDir, 'smoke-report', 'aria.yml');
    writeFileSync(file, '- heading "Report"\n');
    await expect(readEvidenceText(runDir, file)).resolves.toBe('- heading "Report"\n');
  });

  it('reads no more than the cap', async () => {
    const file = join(runDir, 'smoke-report', 'aria.yml');
    writeFileSync(file, 'a'.repeat(10_000));
    await expect(readEvidenceText(runDir, file, 16)).resolves.toBe('a'.repeat(16));
  });

  it('refuses a path outside the run directory, directly or through ..', async () => {
    const secret = join(outside, 'secret.txt');
    writeFileSync(secret, 'outside the run');
    await expect(readEvidenceText(runDir, secret)).resolves.toBeNull();
    await expect(
      readEvidenceText(runDir, join(runDir, '..', '..', 'outside', 'secret.txt')),
    ).resolves.toBeNull();
    await expect(readEvidenceText(runDir, runDir)).resolves.toBeNull();
  });

  it('refuses a file reached through a redirected directory inside the run directory', async () => {
    writeFileSync(join(outside, 'aria.yml'), 'outside the run');
    // A junction needs no privilege on Windows; elsewhere this is a directory symlink.
    symlinkSync(outside, join(runDir, 'swapped'), 'junction');
    await expect(readEvidenceText(runDir, join(runDir, 'swapped', 'aria.yml'))).resolves.toBeNull();
  });

  describe.runIf(process.platform === 'win32')('with Windows short (8.3) path forms', () => {
    const report = '- heading "Report"\n';
    let longRun: string;
    let shortRun: string;

    beforeEach((context) => {
      longRun = realpathSync.native(runDir);
      shortRun = shortPath(longRun);
      // Volumes without 8.3 names cannot express the case.
      if (shortRun.toLowerCase() === longRun.toLowerCase()) context.skip();
      writeFileSync(join(runDir, 'smoke-report', 'aria.yml'), report);
    });

    it('reads a file when the directory and the file use the short form', async () => {
      const file = join(shortRun, 'smoke-report', 'aria.yml');
      await expect(readEvidenceText(shortRun, file)).resolves.toBe(report);
    });

    it('reads a file when only one of the directory and the file uses the short form', async () => {
      const shortFile = join(shortRun, 'smoke-report', 'aria.yml');
      const longFile = join(longRun, 'smoke-report', 'aria.yml');
      await expect(readEvidenceText(longRun, shortFile)).resolves.toBe(report);
      await expect(readEvidenceText(shortRun, longFile)).resolves.toBe(report);
    });

    it('reads a file named through a short component below the directory', async () => {
      const shortReport = shortPath(join(longRun, 'smoke-report'));
      const file = join(shortReport, 'aria.yml');
      await expect(readEvidenceText(longRun, file)).resolves.toBe(report);
    });

    it('still refuses a redirected directory named in the short form', async () => {
      writeFileSync(join(outside, 'aria.yml'), 'outside the run');
      symlinkSync(outside, join(runDir, 'swapped'), 'junction');
      await expect(
        readEvidenceText(shortRun, join(shortRun, 'swapped', 'aria.yml')),
      ).resolves.toBeNull();
      await expect(
        readEvidenceText(shortRun, join(shortPath(join(base, 'outside')), 'aria.yml')),
      ).resolves.toBeNull();
    });
  });
});
