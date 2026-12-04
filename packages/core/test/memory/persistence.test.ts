import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ElementFingerprintSchema,
  HistoryDiffSchema,
  type HistoryDiff,
  type SpecStatusChange,
} from '@verdict/shared';
import { createDatabase, MIGRATIONS_FOLDER } from '../../src/db/database.js';
import { specStatusChangeMapper } from '../../src/db/mappers/index.js';
import { specStatusChanges } from '../../src/db/schema.js';
import { PendingHealSchema, SpecStore, type PendingHeal } from '../../src/memory/index.js';
import { fingerprint, harness, makeSpec, result, type Harness } from './helpers.js';

const change: SpecStatusChange = {
  id: 'change-1',
  specId: 'spec-1',
  fromStatus: 'active',
  toStatus: 'kept',
  reason: 'passed_runs',
  runId: 'run-1',
  createdAt: 1_800_000_000_000,
};

describe('memory mappers and schemas', () => {
  let h: Harness | undefined;

  afterEach(() => {
    h?.close();
    h = undefined;
  });

  it('round-trips a spec status change through its mapper and the database', () => {
    expect(specStatusChangeMapper.fromRow(specStatusChangeMapper.toRow(change))).toEqual(change);
    const manual = { ...change, id: 'change-2', runId: null, reason: 'manual' as const };
    expect(specStatusChangeMapper.fromRow(specStatusChangeMapper.toRow(manual))).toEqual(manual);

    h = harness();
    const run = h.newRun();
    h.addSpec(makeSpec('login-works'), run);
    const stored = { ...change, specId: h.specIdOf('login-works'), runId: run };
    h.db.db.insert(specStatusChanges).values(specStatusChangeMapper.toRow(stored)).run();
    const rows = h.db.db.select().from(specStatusChanges).all();
    expect(rows.map((row) => specStatusChangeMapper.fromRow(row))).toEqual([stored]);
  });

  it('enforces the status change CHECK constraints', () => {
    h = harness();
    const run = h.newRun();
    h.addSpec(makeSpec('login-works'), run);
    const row = {
      ...specStatusChangeMapper.toRow({ ...change, specId: h.specIdOf('login-works'), runId: run }),
      reason: 'whim' as 'manual',
    };
    expect(() => h?.db.db.insert(specStatusChanges).values(row).run()).toThrow(/CHECK/);
    expect(() => specStatusChangeMapper.toRow({ ...change, toStatus: 'gone' as 'kept' })).toThrow();
  });

  it('round-trips fingerprints, pending heals and History diffs through JSON', () => {
    const fp = fingerprint({ inputType: 'submit', inputName: 'go', placeholder: null });
    expect(ElementFingerprintSchema.parse(JSON.parse(JSON.stringify(fp)))).toEqual(fp);
    expect(() => ElementFingerprintSchema.parse({ ...fp, testId: undefined })).toThrow();

    const pending: PendingHeal = {
      baseRevisionId: 'rev-1',
      runId: 'run-2',
      resultId: 'result-2',
      steps: [
        {
          stepIndex: 2,
          oldLocator: { by: 'role', role: 'button', name: 'Sign in' },
          newLocator: { by: 'testid', id: 'login' },
          matched: ['testId'],
        },
      ],
      createdAt: 1,
    };
    expect(PendingHealSchema.parse(JSON.parse(JSON.stringify(pending)))).toEqual(pending);
    expect(() =>
      PendingHealSchema.parse({
        ...pending,
        steps: [{ ...pending.steps[0], matched: ['cssSelector'] }],
      }),
    ).toThrow();

    const diff: HistoryDiff = {
      beforeRunId: 'run-1',
      afterRunId: 'run-2',
      fixed: [
        {
          specId: 'spec-1',
          slug: 'login-works',
          before: {
            resultId: 'r1',
            specRevisionId: 'rev-1',
            revision: 1,
            status: 'failed',
            healed: false,
          },
          after: {
            resultId: 'r2',
            specRevisionId: 'rev-2',
            revision: 2,
            status: 'passed',
            healed: true,
          },
        },
      ],
      newFailures: [],
      stillFailing: [],
      newlyFlaky: [],
    };
    expect(HistoryDiffSchema.parse(JSON.parse(JSON.stringify(diff)))).toEqual(diff);
  });
});

interface Journal {
  entries: { tag: string; when: number }[];
}

describe('migration 0002 on an existing Phase 2 database', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'verdict-memory-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds the lifecycle log and revision guard, keeps the rows and lets the store use them', () => {
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    ) as Journal;
    const phase2 = journal.entries.filter((e) => e.tag < '0002');
    expect(phase2.map((e) => e.tag)).toEqual(['0000_init', '0001_finding_owner_checks']);
    const oldFolder = join(dir, 'migrations-phase2');
    cpSync(MIGRATIONS_FOLDER, oldFolder, { recursive: true });
    writeFileSync(
      join(oldFolder, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: phase2 }),
    );

    const filePath = join(dir, 'verdict.db');
    const old = createDatabase({ filePath, migrationsFolder: oldFolder });
    const spec = makeSpec('login-works');
    old.sqlite.exec(`
      insert into projects (id, path, name, fingerprint, created_at) values ('p1', '/w', 'w', '', 1);
      insert into runs (id, project_id, target_json, origins_json, mode, status, phase, started_at, partial)
        values ('run-old', 'p1', '{}', '[]', 'quick', 'completed', 'done', 10, 0);
      insert into test_specs (id, project_id, slug, origin, status, current_revision_id, created_run_id, healed_count)
        values ('spec-1', 'p1', 'login-works', 'llm', 'active', null, 'run-old', 0);
    `);
    old.sqlite
      .prepare(
        `insert into spec_revisions (id, spec_id, revision, spec_json, reason, created_run_id, created_at)
         values ('rev-1', 'spec-1', 1, ?, 'created', 'run-old', 10)`,
      )
      .run(JSON.stringify(spec));
    old.sqlite.exec(`
      update test_specs set current_revision_id = 'rev-1' where id = 'spec-1';
      insert into test_results (id, run_id, spec_revision_id, status, attempts, action_history_json, healed)
        values ('result-old', 'run-old', 'rev-1', 'failed', 1, '[]', 0);
    `);
    const tablesBefore = old.sqlite
      .prepare("select name from sqlite_master where name = 'spec_status_changes'")
      .all();
    expect(tablesBefore).toEqual([]);
    old.close();

    const upgraded = createDatabase({ filePath });
    try {
      const applied = upgraded.sqlite
        .prepare('select count(*) as n from "__drizzle_migrations"')
        .get() as { n: number };
      expect(applied.n).toBe(journal.entries.length);
      const objects = upgraded.sqlite
        .prepare(
          "select type, name from sqlite_master where name in ('spec_status_changes', 'spec_revisions_immutable', 'test_specs_project_status_idx') order by name",
        )
        .all();
      expect(objects).toEqual([
        { type: 'trigger', name: 'spec_revisions_immutable' },
        { type: 'table', name: 'spec_status_changes' },
        { type: 'index', name: 'test_specs_project_status_idx' },
      ]);
      expect(() => upgraded.sqlite.exec("update spec_revisions set spec_json = '{}'")).toThrow(
        /immutable/,
      );

      upgraded.sqlite.exec(`
        insert into runs (id, project_id, target_json, origins_json, mode, status, phase, started_at, partial)
          values ('run-new', 'p1', '{}', '[]', 'quick', 'completed', 'done', 20, 0);
      `);
      const store = new SpecStore(upgraded, { now: () => 30 });
      const recorded = store.recordResult('run-new', 'rev-1', result('passed'));
      expect(recorded.statusChange).toMatchObject({ specId: 'spec-1', toStatus: 'kept' });
      expect(store.keptSpecsFor('p1').map((s) => [s.slug, s.revisionId, s.keptAt])).toEqual([
        ['login-works', 'rev-1', 30],
      ]);
      const diff = store.diffRuns('run-old', 'run-new');
      expect(diff.fixed.map((e) => [e.specId, e.before?.resultId])).toEqual([
        ['spec-1', 'result-old'],
      ]);
    } finally {
      upgraded.close();
    }
  });
});
