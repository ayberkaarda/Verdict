import { Buffer } from 'node:buffer';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { SharedReportSchema } from '@verdict/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findings } from '../../../src/db/schema.js';
import { shareRunReport, type ReportShareDeps } from '../../../src/report/share/index.js';
import { createRedactor } from '../../../src/security/redactor.js';
import {
  DYNAMIC_SECRET,
  PATTERN_SECRET,
  PROJECT_PATH,
  seedHistory,
  type Seeded,
} from '../../engine/history-seed.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, open: vi.fn(original.open) };
});

let seeded: Seeded;
let destination: string;

beforeEach(async () => {
  seeded = await seedHistory();
  destination = await realpath(await mkdtemp(join(tmpdir(), 'verdict-share-')));
});

afterEach(async () => {
  seeded.close();
  await rm(destination, { recursive: true, force: true });
});

function share(out = destination, runId = seeded.run2) {
  const deps: ReportShareDeps = {
    redactor: createRedactor({ dynamicSecrets: [DYNAMIC_SECRET] }),
    engineVersion: '1.2.3',
    now: 42,
    dataDir: seeded.dataDir,
  };
  return shareRunReport(seeded.db, { runId, destination: out }, deps);
}

describe('shared report', () => {
  it('writes just the two redacted files and renders report values as escaped text', async () => {
    const title = `<script>"a&b"</script><img src="https://example.test/pixel"> 'quoted'`;
    const pathText = String.raw`Path '/private/Folder Name/data.txt' at C:\Private\report.txt`;
    const fileUrl = 'file:///srv/workspace/script.js';
    const viteUrl = 'http://localhost:3000/@fs/srv/workspace/vite.ts';
    const queryUrl = 'https://example.test/?source=%2Fprivate%2Fconfig.txt';
    seeded.db.db
      .update(findings)
      .set({ title, recommendation: `${pathText} and ${fileUrl}, ${viteUrl}, ${queryUrl}` })
      .where(eq(findings.id, seeded.findings.llm))
      .run();
    seeded.runStore.insertEvidence(seeded.run2, 'result', seeded.results.home2, [
      { kind: 'http_response', pathOrJson: '{"body":"private exchange body"}' },
    ]);

    const result = await share();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.directory).toBe(join(destination, `verdict-report-${seeded.run2}`));
    expect((await readdir(result.directory)).sort()).toEqual(['report.html', 'report.json']);

    const json = await readFile(join(result.directory, 'report.json'), 'utf8');
    const html = await readFile(join(result.directory, 'report.html'), 'utf8');
    expect(result.files).toEqual([
      {
        name: 'report.html',
        path: join(result.directory, 'report.html'),
        bytes: Buffer.byteLength(html),
      },
      {
        name: 'report.json',
        path: join(result.directory, 'report.json'),
        bytes: Buffer.byteLength(json),
      },
    ]);
    const report = SharedReportSchema.parse(JSON.parse(json));
    expect(report).toMatchObject({ format: 'verdict.report', version: 1, sharedAt: 42 });
    expect(report.run).toMatchObject({ id: seeded.run2, status: 'completed' });
    expect(report).not.toHaveProperty('evidence');
    expect(report.pages[0]).not.toHaveProperty('screenshot');
    const finding = report.findings.find(({ id }) => id === seeded.findings.llm);
    expect(finding?.title).toBe(title);
    expect(finding?.observations).toEqual([
      {
        text: expect.stringContaining('The API answered 500') as unknown,
        evidenceIds: [seeded.evidence.console],
      },
    ]);
    expect(html).toContain('The API answered 500');
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('<style>');
    expect(html).toContain('&lt;script&gt;&quot;a&amp;b&quot;&lt;/script&gt;');
    expect(html).toContain('&lt;img src=&quot;https&#58;//example.test/pixel&quot;&gt;');
    expect(html).toContain('&#39;quoted&#39;');
    expect(html).toContain('http&#58;//localhost:3000/');
    expect(html).not.toMatch(/<script\b|<img\b|https?:\/\//i);

    const excluded = [
      DYNAMIC_SECRET,
      PATTERN_SECRET,
      PROJECT_PATH,
      'C:/Users/someone/elsewhere.ts',
      '/etc/passwd',
      '/private/Folder Name/data.txt',
      'Private',
      fileUrl,
      '/srv/workspace/vite.ts',
      '%2Fprivate%2Fconfig.txt',
      seeded.dataDir,
      destination,
      'pages/home.jpg',
      'screenshot.jpg',
      'console.json',
      'aria.yaml',
      'TypeError: boom',
      'stderr#1',
      'private exchange body',
    ];
    for (const text of excluded) {
      expect(json).not.toContain(text);
      expect(html).not.toContain(text);
    }
  });

  it('masks paths with spaces and known roots but keeps app routes', async () => {
    const text = String.raw`open C:\Users\Jane Doe\Secret Client\app failed; <C:\Users\jane\x>; app-C:\Users\jane\y; /home/jane doe/proj/.env; ${PROJECT_PATH}/src/a.ts; Navigating to /settings/billing returns 500 via ws://host/x`;
    seeded.db.db
      .update(findings)
      .set({ recommendation: text })
      .where(eq(findings.id, seeded.findings.llm))
      .run();
    const result = await share();
    if (!result.ok) throw new Error(result.message);
    const json = await readFile(join(result.directory, 'report.json'), 'utf8');
    for (const leaked of ['Doe', 'Secret Client', 'jane', 'shop-secret-folder', 'src/a.ts']) {
      expect(json).not.toContain(leaked);
    }
    expect(json).toContain('Navigating to /settings/billing returns 500 via ws://host/x');
  });

  it('returns not_found for an unknown or unsafe run identifier', async () => {
    expect(await share(destination, 'missing')).toMatchObject({ ok: false, code: 'not_found' });
    expect(await share(destination, '../outside')).toMatchObject({ ok: false, code: 'not_found' });
    expect(await readdir(destination)).toEqual([]);
  });

  it('refuses relative, missing, file and protected destinations', async () => {
    const existingFile = join(destination, 'existing.txt');
    await writeFile(existingFile, 'untouched');
    for (const out of [
      'relative',
      join(destination, 'missing'),
      existingFile,
      seeded.dataDir,
      join(seeded.dataDir, 'runs'),
    ]) {
      expect(await share(out)).toMatchObject({ ok: false, code: 'invalid_destination' });
    }
    expect(await readdir(destination)).toEqual(['existing.txt']);
  });

  it('refuses a link or junction in any component of the destination', async () => {
    const real = join(destination, 'real');
    const link = join(destination, 'link');
    await mkdir(join(real, 'child'), { recursive: true });
    await symlink(real, link, 'junction');
    for (const out of [link, join(link, 'child'), `${link}${sep}..${sep}real`]) {
      expect(await share(out)).toMatchObject({ ok: false, code: 'invalid_destination' });
    }
    expect(await readdir(real)).toEqual(['child']);
  });

  it('reserves distinct suffixes for concurrent shares without touching an existing folder', async () => {
    const base = join(destination, `verdict-report-${seeded.run2}`);
    await mkdir(base);
    await writeFile(join(base, 'report.json'), 'existing report');
    const results = await Promise.all([share(), share()]);
    const directories = results.map((result) => {
      if (!result.ok) throw new Error(result.message);
      return result.directory;
    });
    expect(directories.sort()).toEqual([`${base}-1`, `${base}-2`]);
    expect(await readFile(join(base, 'report.json'), 'utf8')).toBe('existing report');
  });

  it('gives up with write_failed after 1000 suffixes', async () => {
    const base = join(destination, `verdict-report-${seeded.run2}`);
    await mkdir(base);
    for (let suffix = 1; suffix <= 1_000; suffix += 1) await mkdir(`${base}-${String(suffix)}`);
    expect(await share()).toMatchObject({ ok: false, code: 'write_failed' });
    expect(await readdir(destination)).toHaveLength(1_001);
  }, 30_000);

  it('returns write_failed and removes the bundle if the second file cannot be created', async () => {
    const { open: realOpen } =
      await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const openMock = vi.mocked(open);
    openMock.mockImplementationOnce(realOpen).mockRejectedValueOnce(new Error('write failed'));
    expect(await share()).toMatchObject({ ok: false, code: 'write_failed' });
    expect(await readdir(destination)).toEqual([]);
  });
});
