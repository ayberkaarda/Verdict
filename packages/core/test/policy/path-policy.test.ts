import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isPolicyViolation, PathPolicy, realpathNative } from '../../src/policy/index.js';

let base: string;
let root: string;
let outside: string;

async function canSymlink(): Promise<boolean> {
  const dir = await mkdtemp(path.join(tmpdir(), 'verdict-link-'));
  try {
    await writeFile(path.join(dir, 'a'), 'a');
    await symlink(path.join(dir, 'a'), path.join(dir, 'b'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const symlinks = await canSymlink();
const isWindows = process.platform === 'win32';
/** TEST-NET-1 (RFC 5737): never routed, so no SMB session can be established. */
const UNREACHABLE_HOST = '192.0.2.1';

async function expectViolation(promise: Promise<unknown>, code: string): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(isPolicyViolation(error), `expected a ${code} refusal`).toBe(true);
  expect((error as { code: string }).code).toBe(code);
}

beforeAll(async () => {
  base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-paths-')));
  root = path.join(base, 'ws');
  outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'swap'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(path.join(base, 'ws-evil'), { recursive: true });
  await writeFile(path.join(root, 'src', 'Index.ts'), 'export const inside = true;\n');
  await writeFile(path.join(root, 'big.txt'), 'x'.repeat(2048));
  await writeFile(path.join(outside, 'secret.txt'), 'outside secret');
  await writeFile(path.join(base, 'ws-evil', 'secret.txt'), 'sibling secret');
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('PathPolicy', () => {
  it('reads a file inside the workspace through a verified handle', async () => {
    const policy = await PathPolicy.create(root);
    expect(await policy.readFile('src/Index.ts')).toContain('inside');
    expect(await policy.readFile(path.join(root, 'src', 'Index.ts'))).toContain('inside');
    expect(await policy.listDir('src')).toEqual(['Index.ts']);
  });

  it('refuses traversal out of the root', async () => {
    const policy = await PathPolicy.create(root);
    await expectViolation(policy.readFile('../outside/secret.txt'), 'outside_workspace');
    await expectViolation(policy.readFile('src/../../outside/secret.txt'), 'outside_workspace');
    await expectViolation(policy.readFile(path.join(outside, 'secret.txt')), 'outside_workspace');
    // A sibling whose name starts with the root's name is not inside the root.
    await expectViolation(policy.readFile('../ws-evil/secret.txt'), 'outside_workspace');
    await expectViolation(policy.readFile('src/\0x'), 'invalid_path');
  });

  it('refuses directories and oversized files', async () => {
    const policy = await PathPolicy.create(root);
    await expectViolation(policy.readFile('src'), 'not_a_file');
    await expectViolation(policy.readFile('big.txt', { maxBytes: 1024 }), 'file_too_large');
    expect(await policy.readFile('big.txt', { maxBytes: 4096 })).toHaveLength(2048);
  });

  it('refuses a junction that escapes the root', async () => {
    const policy = await PathPolicy.create(root);
    const link = path.join(root, 'junction-out');
    await symlink(outside, link, 'junction');
    try {
      await expectViolation(policy.readFile('junction-out/secret.txt'), 'outside_workspace');
      await expectViolation(policy.listDir('junction-out'), 'outside_workspace');
    } finally {
      await rm(link, { recursive: true, force: true });
    }
  });

  it.runIf(symlinks)('refuses file and directory symlinks that escape the root', async () => {
    const policy = await PathPolicy.create(root);
    const fileLink = path.join(root, 'secret-link.txt');
    const dirLink = path.join(root, 'dir-link');
    await symlink(path.join(outside, 'secret.txt'), fileLink, 'file');
    await symlink(outside, dirLink, 'dir');
    try {
      await expectViolation(policy.readFile('secret-link.txt'), 'outside_workspace');
      await expectViolation(policy.readFile('dir-link/secret.txt'), 'outside_workspace');
    } finally {
      await unlink(fileLink);
      await rm(dirLink, { recursive: true, force: true });
    }
  });

  it.runIf(symlinks)('follows a link that stays inside the root to its canonical target', async () => {
    const policy = await PathPolicy.create(root);
    const link = path.join(root, 'inner-link.ts');
    await symlink(path.join(root, 'src', 'Index.ts'), link, 'file');
    try {
      const file = await policy.open('inner-link.ts');
      await file.handle.close();
      expect(file.path).toBe(path.join(root, 'src', 'Index.ts'));
    } finally {
      await unlink(link);
    }
  });

  it('refuses a file replaced by another file between check and open', async () => {
    const target = path.join(root, 'swap', 'replaced.txt');
    await writeFile(target, 'original');
    const policy = await PathPolicy.create(root, {
      beforeOpen: async (canonical) => {
        if (canonical !== target) return;
        await writeFile(`${target}.new`, 'swapped');
        await rename(`${target}.new`, target);
      },
    });
    await expectViolation(policy.readFile('swap/replaced.txt'), 'file_swapped');
  });

  it.runIf(symlinks)('refuses a file swapped for a link between check and open', async () => {
    const target = path.join(root, 'swap', 'linked.txt');
    await writeFile(target, 'original');
    const policy = await PathPolicy.create(root, {
      beforeOpen: async (canonical) => {
        if (canonical !== target) return;
        await unlink(target);
        await symlink(path.join(outside, 'secret.txt'), target, 'file');
      },
    });
    await expectViolation(policy.readFile('swap/linked.txt'), 'file_swapped');
    await unlink(target);
  });

  it('refuses a parent directory swapped for a junction between check and open', async () => {
    const directory = path.join(root, 'swap', 'parent');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'secret.txt'), 'inside copy');
    const policy = await PathPolicy.create(root, {
      beforeOpen: async () => {
        await rename(directory, `${directory}-old`);
        await symlink(outside, directory, 'junction');
      },
    });
    await expectViolation(policy.readFile('swap/parent/secret.txt'), 'file_swapped');
    await rm(directory, { recursive: true, force: true });
  });

  it.runIf(isWindows)('refuses device namespace paths before touching the filesystem', async () => {
    const policy = await PathPolicy.create(root);
    const inside = path.join(root, 'src', 'Index.ts');
    // The same file inside the workspace, spelled through the Win32 device namespaces.
    await expectViolation(policy.readFile('\\\\?\\' + inside), 'invalid_path');
    await expectViolation(policy.readFile('\\\\.\\' + inside), 'invalid_path');
    await expectViolation(policy.readFile('//?/' + inside), 'invalid_path');
    await expectViolation(policy.readFile('\\??\\' + inside), 'invalid_path');
    await expectViolation(PathPolicy.create('\\\\?\\' + root), 'invalid_path');
  });

  it.runIf(isWindows)('refuses a foreign UNC authority without contacting it', async () => {
    const policy = await PathPolicy.create(root);
    const started = Date.now();
    const unc = '\\\\' + UNREACHABLE_HOST + '\\share';
    await expectViolation(policy.readFile(unc + '\\secret.txt'), 'outside_workspace');
    await expectViolation(policy.readFile(`//${UNREACHABLE_HOST}/share/secret.txt`), 'outside_workspace');
    await expectViolation(policy.readDir(unc), 'outside_workspace');
    expect(Date.now() - started).toBeLessThan(1000);
  }, 120_000);

  it.runIf(isWindows && symlinks)('refuses a link inside the workspace whose target is remote', async () => {
    const policy = await PathPolicy.create(root);
    const link = path.join(root, 'remote-link');
    await symlink('\\\\' + UNREACHABLE_HOST + '\\share', link, 'dir');
    try {
      const started = Date.now();
      await expectViolation(policy.readFile('remote-link/secret.txt'), 'outside_workspace');
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      await rm(link, { recursive: true, force: true });
    }
  }, 120_000);

  it('refuses a directory swapped for a junction between check and enumeration', async () => {
    const directory = path.join(root, 'swap', 'listed');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'inside.txt'), 'inside');
    const policy = await PathPolicy.create(root, {
      beforeOpen: async (canonical) => {
        if (canonical !== directory) return;
        await rename(directory, `${directory}-old`);
        await symlink(outside, directory, 'junction');
      },
    });
    try {
      await expectViolation(policy.readDir('swap/listed'), 'file_swapped');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('resolves case-only differences through realpath, never by case folding', async () => {
    const policy = await PathPolicy.create(root);
    const upper = 'SRC/INDEX.TS';
    const caseInsensitive = await policy.exists(upper);
    if (caseInsensitive) {
      const file = await policy.open(upper);
      await file.handle.close();
      // The canonical path carries the on-disk case.
      expect(file.path).toBe(path.join(root, 'src', 'Index.ts'));
      // A root given in another case canonicalises to the same on-disk root.
      const shouted = await PathPolicy.create(path.join(base, 'WS'));
      expect(shouted.root).toBe(root);
      expect(await shouted.readFile(path.join(base, 'WS', 'SRC', 'index.ts'))).toContain('inside');
    } else {
      await expect(policy.readFile(upper)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('keeps fs errors for missing files and requires an absolute root', async () => {
    const policy = await PathPolicy.create(root);
    await expect(policy.readFile('missing.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await policy.exists('missing.txt')).toBe(false);
    await expectViolation(PathPolicy.create('relative/root'), 'invalid_path');
  });
});
