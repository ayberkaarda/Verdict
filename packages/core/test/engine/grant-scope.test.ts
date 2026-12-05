import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEngineHandlers } from '../../src/engine/handlers.js';
import {
  canonicalGrantRoots,
  grantOrigin,
  GrantScope,
  WITHHELD_SOURCE_TEXT,
  type GrantSet,
} from '../../src/engine/grant-scope.js';
import { DYNAMIC_SECRET, seedHistory, type Seeded } from './history-seed.js';

// Grant scoping (SPEC §4.8) over a seeded history: run-2 (an LLM finding with a patch, mapped
// locations and stack evidence) is turned into an attach run with a project folder, run-1 stays a
// managed run of the same project, and run-other belongs to a folder no test grants.

const ORIGIN = 'http://localhost:3000';

let seeded: Seeded;
let base: string;
let granted: string;
let project: string;
let outside: string;
let grants: GrantSet;
let scope: GrantScope;

function setProjectPath(projectId: string, path: string): void {
  seeded.db.sqlite.prepare('update projects set path = ? where id = ?').run(path, projectId);
}

function makeAttach(runId: string, origins: readonly string[]): void {
  seeded.db.sqlite
    .prepare('update runs set target_json = ?, origins_json = ? where id = ?')
    .run(
      JSON.stringify({ kind: 'attach', url: `${ORIGIN}/`, projectPath: project }),
      JSON.stringify(origins),
      runId,
    );
}

beforeEach(async () => {
  seeded = await seedHistory();
  base = realpathSync(mkdtempSync(join(tmpdir(), 'verdict-grants-')));
  granted = join(base, 'granted');
  project = join(granted, 'shop');
  outside = join(base, 'outside');
  mkdirSync(project, { recursive: true });
  mkdirSync(outside, { recursive: true });
  setProjectPath(seeded.projectId, project);
  setProjectPath(seeded.otherProjectId, outside);
  makeAttach(seeded.run2, [ORIGIN]);
  grants = { roots: [granted], origins: [ORIGIN] };
  const handlers = createEngineHandlers({
    db: seeded.db,
    runs: { dataDir: seeded.dataDir, extraSecrets: [DYNAMIC_SECRET] },
  });
  scope = new GrantScope({ db: seeded.db, history: handlers, grants: () => grants });
});

afterEach(() => {
  seeded.close();
  rmSync(base, { recursive: true, force: true });
});

describe('grant inputs', () => {
  it('canonicalises roots and rejects folders that do not exist', async () => {
    const missing = join(base, 'missing');
    const { roots, rejected } = await canonicalGrantRoots([granted, join(granted, '.'), missing]);
    expect(roots).toEqual([realpathSync.native(granted)]);
    expect(rejected).toEqual([missing]);
  });

  it('normalises origins and refuses anything but plain http(s)', () => {
    expect(grantOrigin('http://localhost:3000/some/path?q=1')).toBe(ORIGIN);
    expect(grantOrigin('https://example.test')).toBe('https://example.test:443');
    expect(grantOrigin('file:///etc/passwd')).toBeNull();
    expect(grantOrigin('http://user:pw@localhost:3000')).toBeNull();
    expect(grantOrigin('not a url')).toBeNull();
  });
});

describe('GrantScope', () => {
  it('shows a managed run only when its project folder is inside a granted root', async () => {
    expect(scope.access(seeded.run1)).toEqual({
      visible: true,
      runId: seeded.run1,
      sourceEvidence: true,
    });
    expect(await scope.findings(seeded.otherRun)).toBeNull();
    expect(await scope.getRun(seeded.otherRun)).toBeNull();
    grants = { roots: [outside], origins: [ORIGIN] };
    expect(scope.access(seeded.run1)).toEqual({ visible: false });
    expect(scope.access(seeded.otherRun).visible).toBe(true);
  });

  it('answers a foreign id exactly like a missing one', async () => {
    grants = { roots: [], origins: [] };
    const foreign = await scope.bundle(seeded.results.home2);
    const missing = await scope.bundle('no-such-result');
    expect(foreign).toBeNull();
    expect(missing).toBeNull();
    expect(await scope.findings(seeded.run2)).toBeNull();
    expect(await scope.findings('no-such-run')).toBeNull();
  });

  it('uses one joined lookup for both foreign and missing result IDs', async () => {
    grants = { roots: [], origins: [] };
    const prepare = vi.spyOn(seeded.db.sqlite, 'prepare');
    try {
      for (const id of [seeded.results.home2, 'no-such-result']) {
        prepare.mockClear();
        expect(await scope.bundle(id)).toBeNull();
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(prepare.mock.calls[0]?.[0]).toMatch(/join "runs"/i);
        expect(prepare.mock.calls[0]?.[0]).toMatch(/join "projects"/i);
      }
    } finally {
      prepare.mockRestore();
    }
  });

  it('a granted parent root covers subfolders, a sibling with a shared prefix does not', () => {
    grants = { roots: [`${granted}-not`], origins: [] };
    expect(scope.access(seeded.run1).visible).toBe(false);
    grants = { roots: [base], origins: [] };
    expect(scope.access(seeded.run1).visible).toBe(true);
  });

  it('shows an attach run only when its attach origin and every OriginSet origin are granted', () => {
    grants = { roots: [granted], origins: ['http://localhost:3001'] };
    expect(scope.access(seeded.run2).visible).toBe(false);
    grants = { roots: [], origins: [ORIGIN] };
    expect(scope.access(seeded.run2).visible).toBe(true);
    makeAttach(seeded.run2, [ORIGIN, 'http://127.0.0.1:4000']);
    expect(scope.access(seeded.run2).visible).toBe(false);
  });

  it('gives the full bundle of an attach run whose folder is granted', async () => {
    const bundle = await scope.bundle(seeded.results.home2);
    expect(bundle?.locations.status).toBe('mapped');
    expect(bundle?.evidence.some((entry) => entry.kind === 'stack')).toBe(true);
    expect(bundle?.findings[0]?.patch).toContain('routes.ts');
  });

  it('returns only browser evidence and allowlisted metadata for a source-withheld attach run', async () => {
    seeded.db.sqlite
      .prepare(`update findings set title = ?, observations_json = ?, reproduction_steps_json = ?
        where run_id = ? and source = 'llm'`)
      .run(
        'const hiddenTitle = true',
        JSON.stringify([{ text: 'Mapped to src/routes.ts:12:4', evidenceIds: [seeded.evidence.stack] }]),
        JSON.stringify(['Open the local source module']),
        seeded.run2,
      );
    seeded.db.sqlite
      .prepare('update test_results set error_message = ? where id = ?')
      .run('error at src/private.ts:15:9', seeded.results.home2);
    grants = { roots: [outside], origins: [ORIGIN] };
    expect(scope.access(seeded.run2)).toEqual({
      visible: true,
      runId: seeded.run2,
      sourceEvidence: false,
    });
    const bundle = await scope.bundle(seeded.results.home2);
    expect(bundle).not.toBeNull();
    expect(bundle?.locations).toEqual({ status: 'unknown' });
    expect(bundle?.evidence.some((entry) => entry.kind === 'stack')).toBe(false);
    expect(bundle?.evidence.some((entry) => entry.kind === 'screenshot')).toBe(true);
    const finding = bundle?.findings.find((item) => item.source === 'llm');
    expect(finding).toMatchObject({
      patch: null,
      hasPatch: false,
      patchStatus: 'none',
      files: [],
      hypothesis: WITHHELD_SOURCE_TEXT,
      recommendation: WITHHELD_SOURCE_TEXT,
    });
    expect(finding?.critic).toBeNull();
    const text = JSON.stringify(bundle);
    expect(text).not.toContain('routes.ts');
    expect(text).not.toContain(seeded.evidence.stack);
    expect(text).not.toContain('hiddenTitle');
    expect(text).not.toContain('local source module');
    expect(text).not.toContain('src/private.ts');

    const findings = await scope.findings(seeded.run2);
    expect(findings?.length).toBe(2);
    expect(JSON.stringify(findings)).not.toMatch(/routes\.ts|hiddenTitle|local source module/);
    const runner = findings?.find((item) => item.source === 'runner');
    expect(runner?.hypothesis).toBe(WITHHELD_SOURCE_TEXT);
  });

  it('an attach run without a project folder never exposes source evidence', () => {
    seeded.db.sqlite
      .prepare('update runs set project_id = ? where id = ?')
      .run(seeded.runStore.ensureProject(`attach:${ORIGIN}`, ORIGIN, 0).id, seeded.run2);
    grants = { roots: [base], origins: [ORIGIN] };
    expect(scope.access(seeded.run2)).toMatchObject({ visible: true, sourceEvidence: false });
  });

  it('scrubs path and line coordinates from allowlisted browser URLs', async () => {
    const target = { kind: 'attach', url: `${ORIGIN}/assets/source.ts:27:4` };
    seeded.db.sqlite.prepare('update runs set target_json = ? where id = ?')
      .run(JSON.stringify(target), seeded.run2);
    grants = { roots: [], origins: [ORIGIN] };
    const run = await scope.getRun(seeded.run2);
    expect(run?.summary.target.url).toContain('[source location withheld]');
    expect(run?.summary.target.url).not.toContain('source.ts');
  });

  it('lists only visible runs, newest first', async () => {
    expect((await scope.listRuns(10)).map((run) => run.id)).toEqual([seeded.run2, seeded.run1]);
    grants = { roots: [outside], origins: [] };
    expect((await scope.listRuns(10)).map((run) => run.id)).toEqual([seeded.otherRun]);
    grants = { roots: [granted], origins: [ORIGIN] };
    expect((await scope.listRuns(1)).map((run) => run.id)).toEqual([seeded.run2]);
  });
});
