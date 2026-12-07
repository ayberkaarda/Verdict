import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PathPolicy } from '../../../src/policy/path-policy.js';
import { runSast, SAST_LIMITS } from '../../../src/scanner/sast/index.js';

const registerSecrets = (): void => undefined;

describe('SAST workspace walk', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'verdict-sast-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function put(relative: string, content: string): Promise<void> {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  it('honors exclusions, skips oversized and unreadable files, and ignores links', async () => {
    const source = 'eval(dynamicSource);';
    await Promise.all([
      put('root.ts', source),
      put('large.js', 'x'.repeat(81)),
      put('unreadable.js', source),
      put('bundle.min.js', source),
      put('bundle.js.map', source),
      put('dist/ignored.js', source),
      put('sub/one.ts', source),
      put('sub/deeper/two.ts', source),
      put('test/sample.ts', source),
      put('.env.local', 'TOKEN=sk-fake-fixture-Q8w6E4r2T9y7'),
      put('.env.example', 'TOKEN=sk-fake-fixture-Q8w6E4r2T9y7'),
      put('package-lock.json', '{"token":"sk-fake-fixture-Z9a8C7d6E5f4"}'),
    ]);
    await symlink(join(root, 'sub'), join(root, 'alias'), 'junction');
    const paths = await PathPolicy.create(root, {
      beforeOpen(path) {
        if (path.endsWith('unreadable.js')) throw new Error('File disappeared');
      },
    });

    const result = await runSast({
      paths,
      signal: new AbortController().signal,
      registerSecrets,
      limits: { ...SAST_LIMITS, maxDepth: 1, maxFileBytes: 80 },
    });

    expect(result.status).toBe('completed');
    expect(result.filesScanned).toBe(4);
    expect(result.filesSkipped).toBe(2);
    expect(result.candidates.map(({ target }) => target)).toEqual([
      '.env.example',
      'root.ts',
      'sub/one.ts',
    ]);
  }, 20_000);

  it('returns the sorted prefix and marks an exact file or byte cap incomplete', async () => {
    const first = 'eval(first); // é';
    await put('b.js', 'eval(second);');
    await put('a.js', first);
    const paths = await PathPolicy.create(root);
    const signal = new AbortController().signal;

    for (const limitHit of ['files', 'bytes'] as const) {
      const caps =
        limitHit === 'files' ? { maxFiles: 1 } : { maxTotalBytes: Buffer.byteLength(first) };
      const result = await runSast({
        paths,
        signal,
        registerSecrets,
        limits: { ...SAST_LIMITS, ...caps },
      });
      expect(result).toMatchObject({
        status: 'incomplete',
        filesScanned: 1,
        limitHit,
        aborted: false,
      });
      expect(result.candidates.map(({ target }) => target)).toEqual(['a.js']);
    }
  }, 20_000);

  it('counts the file that would overrun the byte cap without scanning it', async () => {
    await put('a.js', 'eval(first);');
    const paths = await PathPolicy.create(root);
    const result = await runSast({
      paths,
      signal: new AbortController().signal,
      registerSecrets,
      limits: { ...SAST_LIMITS, maxTotalBytes: 3 },
    });
    expect(result).toMatchObject({
      status: 'incomplete',
      filesScanned: 0,
      filesSkipped: 1,
      limitHit: 'bytes',
      candidates: [],
    });
  });

  it('terminates the worker when aborted while submitting a batch', async () => {
    await put('a.js', 'eval(first);');
    const paths = await PathPolicy.create(root);
    const controller = new AbortController();
    const posted = vi.spyOn(Worker.prototype, 'postMessage').mockImplementationOnce(() => {
      controller.abort();
    });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const registered: (readonly string[])[] = [];
    try {
      const result = await runSast({
        paths,
        signal: controller.signal,
        registerSecrets: (values) => registered.push(values),
      });
      expect(posted).toHaveBeenCalledOnce();
      expect(terminate).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ status: 'incomplete', filesScanned: 0, aborted: true });
      expect(result.limitHit).toBeUndefined();
      expect(registered).toEqual([[]]);
    } finally {
      posted.mockRestore();
      terminate.mockRestore();
    }
  }, 20_000);

  it('completes when the files exactly fill a cap and nothing is left over', async () => {
    const source = 'eval(only);';
    await put('a.js', source);
    const paths = await PathPolicy.create(root);
    for (const caps of [{ maxFiles: 1 }, { maxTotalBytes: Buffer.byteLength(source) }]) {
      const result = await runSast({
        paths,
        signal: new AbortController().signal,
        registerSecrets,
        limits: { ...SAST_LIMITS, ...caps },
      });
      expect(result).toMatchObject({ status: 'completed', filesScanned: 1, filesSkipped: 0 });
      expect(result.limitHit).toBeUndefined();
    }
  }, 20_000);

  it('reads secret-bearing config and limits test folders to token and key rules', async () => {
    // Built at run time so no provider-shaped literal sits in the repository.
    const token = ['sk', 'fake', 'fixture', 'walk', 'token', '0001'].join('-');
    await Promise.all([
      put('Dockerfile', `ENV SERVICE_TOKEN=${token}`),
      put('config/app.yml', 'clientSecret: "Hq7#Vb2!Lp9@Xm4$Rt"'),
      put('__tests__/a.ts', `eval(input);\nconst token = '${token}';`),
      put('e2e/b.spec.ts', "db.query('SELECT a FROM b WHERE c = ' + input);"),
      put('src/c.test.tsx', "export const apiKey = 'Zr8!Kd3@Wq6#Tn1$Mb';"),
      put('.env', `TOKEN=${token}`),
      put('.env.production', `TOKEN=${token}`),
      put('notes.md', `TOKEN=${token}`),
    ]);
    const registered: string[] = [];
    const result = await runSast({
      paths: await PathPolicy.create(root),
      signal: new AbortController().signal,
      registerSecrets: (values) => registered.push(...values),
    });
    expect(result.filesScanned).toBe(5);
    expect(result.candidates.map(({ ruleId, target }) => `${ruleId} ${target}`).sort()).toEqual([
      'secrets.high-entropy-literal config/app.yml',
      'secrets.provider-token Dockerfile',
      'secrets.provider-token __tests__/a.ts',
    ]);
    expect(registered.sort()).toEqual(['Hq7#Vb2!Lp9@Xm4$Rt', token]);
    expect(JSON.stringify(result)).not.toContain(token);
  }, 20_000);

  it('registers the secrets of finished batches when aborted mid-walk', async () => {
    const token = ['sk', 'fake', 'fixture', 'abort', 'token', '0001'].join('-');
    await put('f00.js', `const value = '${token}';`);
    for (let index = 1; index < 30; index += 1) {
      await put(`f${String(index).padStart(2, '0')}.js`, 'export {};');
    }
    // The first batch (24 files) is scanned; the walk is cancelled while it reads f26.js.
    const controller = new AbortController();
    const paths = await PathPolicy.create(root, {
      beforeOpen(path) {
        if (path.endsWith('f26.js')) controller.abort();
      },
    });
    const registerSpy = vi.fn<(values: readonly string[]) => void>();
    const result = await runSast({
      paths,
      signal: controller.signal,
      registerSecrets: registerSpy,
    });
    expect(result).toMatchObject({ status: 'incomplete', aborted: true, filesScanned: 24 });
    expect(result.candidates.map(({ target }) => target)).toEqual(['f00.js']);
    expect(registerSpy).toHaveBeenCalledExactlyOnceWith([token]);
  }, 20_000);
});
