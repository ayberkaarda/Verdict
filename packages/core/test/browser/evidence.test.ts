import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvidencePathError, EvidenceWriter } from '../../src/browser/index.js';
import { createRedactor } from '../../src/security/index.js';

let base: string;
let dataDir: string;
let outside: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'verdict-evidence-'));
  dataDir = join(base, 'data');
  outside = join(base, 'outside');
  mkdirSync(dataDir);
  mkdirSync(outside);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
function linkDirectory(target: string, path: string): void {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

describe('EvidenceWriter', () => {
  it('writes redacted evidence below the canonical data directory', async () => {
    const writer = (await EvidenceWriter.open(dataDir)).scope('runs', 'run-1');
    const redactor = createRedactor({ dynamicSecrets: ['writer-Secret-Value-2c9e'] });
    const path = await writer.writeRedactedJson(
      ['spec-a', 'console.json'],
      { line: 'leak writer-Secret-Value-2c9e' },
      redactor,
    );
    expect(path.startsWith(writer.root)).toBe(true);
    expect(readFileSync(path, 'utf8')).toContain('[REDACTED:');
  });

  it('refuses a redirected runs folder and writes nothing outside', async () => {
    linkDirectory(outside, join(dataDir, 'runs'));
    const writer = (await EvidenceWriter.open(dataDir)).scope('runs', 'run-1');
    await expect(writer.write(['pages', '000.jpg'], Buffer.from('x'))).rejects.toBeInstanceOf(
      EvidencePathError,
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a redirected component deeper in the path', async () => {
    mkdirSync(join(dataDir, 'runs', 'run-1'), { recursive: true });
    linkDirectory(outside, join(dataDir, 'runs', 'run-1', 'spec-a'));
    const writer = (await EvidenceWriter.open(dataDir)).scope('runs', 'run-1');
    await expect(writer.write(['spec-a', 'aria.yaml'], 'x')).rejects.toBeInstanceOf(
      EvidencePathError,
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('never opens an existing file or link at the target', async () => {
    const writer = (await EvidenceWriter.open(dataDir)).scope('runs', 'run-1');
    await writer.write(['spec-a', 'console.json'], 'first');
    await expect(writer.write(['spec-a', 'console.json'], 'second')).rejects.toThrow();
    const target = join(outside, 'victim.txt');
    writeFileSync(target, 'untouched');
    let linked = true;
    try {
      symlinkSync(target, join(writer.dir, 'spec-a', 'page.json'), 'file');
    } catch {
      linked = false; // File symlinks need a privilege on Windows.
    }
    if (linked) {
      await expect(writer.write(['spec-a', 'page.json'], 'evil')).rejects.toThrow();
      expect(readFileSync(target, 'utf8')).toBe('untouched');
    }
  });

  it('refuses path components that are not plain names', () => {
    const writer = (async () => EvidenceWriter.open(dataDir))();
    return writer.then((w) => {
      for (const bad of ['..', '.', 'a/b', 'a\\b', 'NUL', 'con.txt', '', 'x.']) {
        expect(() => w.scope(bad)).toThrow(EvidencePathError);
      }
    });
  });
});
