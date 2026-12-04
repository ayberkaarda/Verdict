import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { critiqueFinding, FindingCritic, type CriticReport } from '../../../src/analysis/critic.js';
import type { EvidenceItem } from '../../../src/analysis/failure-types.js';
import type { FindingDraft } from '../../../src/analysis/finding-schema.js';
import { PathPolicy } from '../../../src/policy/path-policy.js';

const A = 'export function a() {\n  return 1;\n}\n';
const B = 'export function b() {\n  return 2;\n}\n';

let root: string;
let outside: string;
let critic: FindingCritic;

beforeAll(async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'verdict-critic-'));
  root = path.join(base, 'workspace');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'a.ts'), A);
  writeFileSync(path.join(root, 'src', 'b.ts'), B);
  writeFileSync(path.join(root, 'src', 'other.ts'), A);
  outside = path.join(base, 'outside.ts');
  writeFileSync(outside, A);
  critic = new FindingCritic({ pathPolicy: await PathPolicy.create(root) });
});

afterAll(() => {
  rmSync(path.dirname(root), { recursive: true, force: true });
});

const evidence: EvidenceItem[] = [
  { id: 'net#1', kind: 'http_response', status: 500, text: 'boom' },
  { id: 'console#1', kind: 'console', text: 'error' },
];

function draft(overrides: Partial<FindingDraft> = {}): FindingDraft {
  return {
    title: 'Function a returns the wrong value',
    severity: 'high',
    confidence: 0.9,
    category: 'backend',
    observations: [{ text: 'The API answered 500.', evidenceIds: ['net#1'] }],
    hypothesis: 'a() returns 1 instead of 2.',
    affectedFiles: ['src/a.ts'],
    recommendation: 'Return 2.',
    reproductionSteps: ['Open /'],
    ...overrides,
  };
}

const PATCH_A = [
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,3 @@',
  ' export function a() {',
  '-  return 1;',
  '+  return 2;',
  ' }',
  '',
].join('\n');

/** A hunk whose context does not match src/b.ts. */
const PATCH_B_STALE = [
  '--- a/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -1,3 +1,3 @@',
  ' export function b() {',
  '-  return 3;',
  '+  return 4;',
  ' }',
  '',
].join('\n');

function parsed(json: string): CriticReport {
  return JSON.parse(json) as CriticReport;
}

describe('FindingCritic observations', () => {
  it('keeps observations citing bundle evidence and drops the others', async () => {
    const result = await critic.review(
      draft({
        observations: [
          { text: 'kept', evidenceIds: ['net#1'] },
          { text: 'invented', evidenceIds: ['net#9', 'stack#4'] },
          { text: 'partly valid', evidenceIds: ['console#1', 'net#7'] },
        ],
      }),
      evidence,
    );
    expect(result.finding.observations).toEqual([
      { text: 'kept', evidenceIds: ['net#1'] },
      { text: 'partly valid', evidenceIds: ['console#1'] },
    ]);
    expect(result.critic.observations).toEqual({
      kept: 2,
      dropped: [{ index: 1, invalidIds: ['net#9', 'stack#4'] }],
      removedIds: [{ index: 2, ids: ['net#7'] }],
    });
    expect(result.finding.confidence).toBe(0.9);
  });

  it('caps confidence at 0.5 when no observation survives', async () => {
    const result = await critic.review(
      draft({ observations: [{ text: 'invented', evidenceIds: ['net#9'] }] }),
      ['net#1'],
    );
    expect(result.finding.observations).toEqual([]);
    expect(result.finding.confidence).toBe(0.5);
    expect(result.critic.confidence.adjustments).toHaveLength(1);
    // A draft already below the cap keeps its confidence.
    const low = await critic.review(draft({ confidence: 0.3, observations: [] }), evidence);
    expect(low.finding.confidence).toBe(0.3);
  });
});

describe('FindingCritic files', () => {
  it('keeps files that open through PathPolicy and drops missing or outside ones', async () => {
    const result = await critic.review(
      draft({
        affectedFiles: ['src/a.ts', './src/a.ts', 'src/missing.ts', outside, '../outside.ts'],
      }),
      evidence,
    );
    expect(result.finding.affectedFiles).toEqual(['src/a.ts']);
    expect(result.critic.files.dropped).toEqual([
      { path: 'src/missing.ts', reason: 'not_found' },
      { path: outside, reason: 'outside_workspace' },
      { path: '../outside.ts', reason: 'outside_workspace' },
    ]);
    expect(result.finding.confidence).toBe(0.9);
  });

  it('reduces confidence by 0.1 when every affected file is dropped', async () => {
    const result = await critic.review(draft({ affectedFiles: ['src/missing.ts'] }), evidence);
    expect(result.finding.affectedFiles).toEqual([]);
    expect(result.finding.confidence).toBe(0.8);
    const none = await critic.review(draft({ affectedFiles: [] }), evidence);
    expect(none.finding.confidence).toBe(0.9);
    const both = await critic.review(
      draft({ affectedFiles: ['src/missing.ts'], observations: [] }),
      evidence,
    );
    expect(both.finding.confidence).toBe(0.4);
  });
});

describe('FindingCritic patch', () => {
  it('reports none without a patch', async () => {
    const result = await critic.review(draft(), evidence);
    expect(result.patchStatus).toBe('none');
    expect(result.critic.patch).toEqual({ status: 'none', files: [] });
  });

  it('accepts a patch whose hunks match the verified file', async () => {
    const result = await critic.review(draft({ patch: PATCH_A }), evidence);
    expect(result.patchStatus).toBe('applies');
    expect(result.finding.patch).toBe(PATCH_A);
    expect(result.critic.patch.files).toEqual([
      {
        oldPath: 'a/src/a.ts',
        newPath: 'b/src/a.ts',
        file: 'src/a.ts',
        status: 'applies',
        hunks: 1,
      },
    ]);
    expect(result.finding.confidence).toBe(0.9);
  });

  it('rejects a patch whose header path differs from the verified file', async () => {
    const other = PATCH_A.replaceAll('src/a.ts', 'src/other.ts');
    const unverified = await critic.review(draft({ patch: other }), evidence);
    expect(unverified.patchStatus).toBe('rejected');
    expect(unverified.critic.patch.reason).toBe('unverified_file');
    expect(unverified.finding.patch).toBeUndefined();
    expect(unverified.finding.confidence).toBe(0.7);

    const crossed = PATCH_A.replace('+++ b/src/a.ts', '+++ b/src/b.ts');
    const mismatch = await critic.review(
      draft({ affectedFiles: ['src/a.ts', 'src/b.ts'], patch: crossed }),
      evidence,
    );
    expect(mismatch.patchStatus).toBe('rejected');
    expect(mismatch.critic.patch.files).toEqual([
      {
        oldPath: 'a/src/a.ts',
        newPath: 'b/src/b.ts',
        file: null,
        status: 'rejected',
        reason: 'header_mismatch',
        hunks: 1,
      },
    ]);
    expect(mismatch.finding.patch).toBeUndefined();
  });

  it.each([
    [
      'creation',
      ['--- /dev/null', '+++ b/src/new.ts', '@@ -0,0 +1,1 @@', '+export const x = 1;', ''],
      'create',
    ],
    [
      'git creation',
      [
        'diff --git a/src/a.ts b/src/a.ts',
        'new file mode 100644',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -0,0 +1,1 @@',
        '+export const x = 1;',
        '',
      ],
      'create',
    ],
    [
      'deletion',
      [
        '--- a/src/a.ts',
        '+++ /dev/null',
        '@@ -1,3 +0,0 @@',
        '-export function a() {',
        '-  return 1;',
        '-}',
        '',
      ],
      'delete',
    ],
    [
      'rename',
      [
        'diff --git a/src/a.ts b/src/b.ts',
        'similarity index 100%',
        'rename from src/a.ts',
        'rename to src/b.ts',
        '',
      ],
      'rename',
    ],
  ])('rejects a file %s', async (_name, lines, reason) => {
    const result = await critic.review(
      draft({ affectedFiles: ['src/a.ts', 'src/b.ts'], patch: lines.join('\n') }),
      evidence,
    );
    expect(result.patchStatus).toBe('rejected');
    expect(result.critic.patch.files[0]).toMatchObject({ status: 'rejected', reason });
    expect(result.finding.patch).toBeUndefined();
    expect(result.finding.confidence).toBe(0.7);
  });

  it.each([
    [
      'an absolute old header',
      () => PATCH_A.replace('--- a/src/a.ts', `--- ${path.join(root, 'src', 'a.ts')}`),
    ],
    [
      'an absolute new header',
      () => PATCH_A.replace('+++ b/src/a.ts', `+++ ${path.join(root, 'src', 'a.ts')}`),
    ],
    ['a POSIX absolute header', () => PATCH_A.replace('--- a/src/a.ts', '--- /src/a.ts')],
    ['a drive-letter header', () => PATCH_A.replace('+++ b/src/a.ts', '+++ C:/work/src/a.ts')],
    [
      'a parent component resolving back',
      () => PATCH_A.replace('--- a/src/a.ts', '--- a/src/../src/a.ts'),
    ],
    [
      'a backslash parent component',
      () => PATCH_A.replace('+++ b/src/a.ts', '+++ b/src\\..\\src\\a.ts'),
    ],
    ['a current-directory component', () => PATCH_A.replace('--- a/src/a.ts', '--- a/./src/a.ts')],
  ])('rejects %s before resolving it', async (_name, patch) => {
    const result = await critic.review(draft({ patch: patch() }), evidence);
    expect(result.patchStatus).toBe('rejected');
    expect(result.critic.patch.files[0]).toMatchObject({
      status: 'rejected',
      reason: 'unsafe_path',
    });
    expect(result.finding.patch).toBeUndefined();
  });

  it.each([
    ['a binary marker', ['Binary files a/src/a.ts and b/src/a.ts differ'], 'binary'],
    ['a git binary patch', ['GIT binary patch', 'literal 0', 'HcmV?d00001', ''], 'binary'],
    ['a rename marker', ['rename from src/a.ts', 'rename to src/a.ts'], 'rename'],
    ['a copy marker', ['copy from src/b.ts', 'copy to src/a.ts'], 'copy'],
  ])('rejects a patch carrying %s next to an applying hunk', async (_name, lines, reason) => {
    const patch = ['diff --git a/src/a.ts b/src/a.ts', ...lines, PATCH_A].join('\n');
    const result = await critic.review(draft({ patch }), evidence);
    expect(result.patchStatus).toBe('rejected');
    expect(result.critic.patch.reason).toBe(reason);
    expect(result.finding.patch).toBeUndefined();
  });

  it('records per-file results when one file of a multi-file patch does not apply', async () => {
    const patch = `${PATCH_A}${PATCH_B_STALE}`;
    const result = await critic.review(
      draft({ affectedFiles: ['src/a.ts', 'src/b.ts'], patch }),
      evidence,
    );
    expect(result.patchStatus).toBe('does_not_apply');
    expect(result.critic.patch.files).toEqual([
      {
        oldPath: 'a/src/a.ts',
        newPath: 'b/src/a.ts',
        file: 'src/a.ts',
        status: 'applies',
        hunks: 1,
      },
      {
        oldPath: 'a/src/b.ts',
        newPath: 'b/src/b.ts',
        file: 'src/b.ts',
        status: 'does_not_apply',
        hunks: 1,
      },
    ]);
    // A patch that does not apply is still shown, with its status.
    expect(result.finding.patch).toBe(patch);
    expect(result.finding.confidence).toBe(0.7);
    expect(parsed(result.criticJson)).toEqual(result.critic);
  });

  it('rejects a patch for a file that is not among the verified affected files', async () => {
    const result = await critic.review(
      draft({ affectedFiles: ['src/b.ts'], patch: PATCH_A }),
      evidence,
    );
    expect(result.patchStatus).toBe('rejected');
    expect(result.critic.patch.files[0]).toMatchObject({ reason: 'unverified_file' });
  });

  it('rejects an unparseable patch and one without file headers', async () => {
    const broken = await critic.review(
      draft({ patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n-  return 1;\n' }),
      evidence,
    );
    expect(broken.patchStatus).toBe('rejected');
    expect(broken.critic.patch.reason).toBe('unparseable');

    const headless = await critic.review(
      draft({ patch: '@@ -1,3 +1,3 @@\n export function a() {\n-  return 1;\n+  return 2;\n }\n' }),
      evidence,
    );
    expect(headless.patchStatus).toBe('rejected');
    expect(headless.critic.patch.files[0]).toMatchObject({ reason: 'missing_header' });
  });

  it('combines every adjustment and serialises the report', async () => {
    const result = await critiqueFinding(
      draft({
        observations: [{ text: 'invented', evidenceIds: ['nope#1'] }],
        affectedFiles: ['src/missing.ts'],
        patch: PATCH_A,
      }),
      evidence,
      { pathPolicy: await PathPolicy.create(root) },
    );
    // 0.9 -> capped 0.5 -> -0.2 (rejected: its file was not verified) -> -0.1
    expect(result.finding.confidence).toBe(0.2);
    expect(result.critic.confidence).toMatchObject({ original: 0.9, final: 0.2 });
    expect(result.critic.confidence.adjustments).toHaveLength(3);
    expect(parsed(result.criticJson)).toEqual(result.critic);
  });

  it('reads the verified files through the supplied reader', async () => {
    const reads: string[] = [];
    const custom = new FindingCritic({
      pathPolicy: await PathPolicy.create(root),
      readFile: async (file) => {
        reads.push(path.basename(file.path));
        return (await file.handle.readFile('utf8')).replace('return 1;', 'return 5;');
      },
    });
    const result = await custom.review(draft({ patch: PATCH_A }), evidence);
    expect(reads).toEqual(['a.ts']);
    expect(result.patchStatus).toBe('does_not_apply');
  });
});
