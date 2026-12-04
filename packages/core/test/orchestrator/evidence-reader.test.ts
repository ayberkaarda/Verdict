// Stored evidence is read back only below the run's evidence directory, through a handle verified
// against the checked path, and never beyond the read cap.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
});
