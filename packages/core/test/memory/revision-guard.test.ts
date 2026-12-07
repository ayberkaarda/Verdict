import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase, MIGRATIONS_FOLDER } from '../../src/db/database.js';
import { SpecStore } from '../../src/memory/index.js';
import { fingerprint, harness, makeSpec, result, type Harness } from './helpers.js';

// Spec revisions and their locator fingerprints are history (SPEC §6): SQL refuses to delete,
// replace or rewrite them while a result or the owning spec still needs them. Deleting a whole run
// (its results and fingerprints) or a whole project keeps working.

let h: Harness;

afterEach(() => {
  h.close();
});

interface Seeded {
  readonly run1: string;
  readonly run2: string;
  readonly specId: string;
  readonly rev1: string;
  readonly rev2: string;
  readonly result1: string;
}

/** rev1 executed in run1 (with fingerprints); rev2 is current, created by run2, never executed. */
function seed(): Seeded {
  h = harness();
  const run1 = h.newRun();
  const rev1 = h.addSpec(makeSpec('login-works'), run1);
  const specId = h.specIdOf('login-works');
  const result1 = h.store.recordResult(run1, rev1, result('passed'), [
    { stepIndex: 2, fingerprint: fingerprint() },
  ]).resultId;
  const run2 = h.newRun();
  const rev2 = h.store.newRevision(
    specId,
    makeSpec('login-works', { title: 'Edited' }),
    'edit',
    run2,
  ).id;
  return { run1, run2, specId, rev1, rev2, result1 };
}

function count(table: string, where = '1 = 1', ...params: unknown[]): number {
  const row = h.db.sqlite
    .prepare(`select count(*) as n from ${table} where ${where}`)
    .get(...params) as { n: number };
  return row.n;
}

const revisionColumns = `id, spec_id, revision, spec_json, reason, created_run_id, created_at`;

describe('spec revision guard', () => {
  it('refuses to delete a revision that results executed', () => {
    const s = seed();
    expect(() =>
      h.db.sqlite.prepare('delete from spec_revisions where id = ?').run(s.rev1),
    ).toThrow(/spec_revisions rows/);
    expect(count('test_results', 'id = ?', s.result1)).toBe(1);
    expect(count('locator_fingerprints', 'result_id = ?', s.result1)).toBe(1);
  });

  it('refuses to delete the current or any other revision of a retained spec', () => {
    const s = seed();
    expect(() =>
      h.db.sqlite.prepare('delete from spec_revisions where id = ?').run(s.rev2),
    ).toThrow(/spec_revisions rows/);
    expect(() => h.db.sqlite.prepare('delete from spec_revisions').run()).toThrow(
      /spec_revisions rows/,
    );
    expect(h.store.spec(s.specId).currentRevisionId).toBe(s.rev2);
    expect(count('spec_revisions', 'spec_id = ?', s.specId)).toBe(2);
  });

  it('refuses to replace a revision through INSERT OR REPLACE', () => {
    const s = seed();
    expect(() =>
      h.db.sqlite
        .prepare(
          `insert or replace into spec_revisions (${revisionColumns})
           select id, spec_id, revision, '{}', reason, created_run_id, created_at
           from spec_revisions where id = ?`,
        )
        .run(s.rev1),
    ).toThrow(/spec_revisions rows/);
    expect(() =>
      h.db.sqlite
        .prepare(
          `insert or replace into spec_revisions (${revisionColumns})
           select 'rev-copy', spec_id, revision, '{}', reason, created_run_id, created_at
           from spec_revisions where id = ?`,
        )
        .run(s.rev1),
    ).toThrow(/spec_revisions rows/);
    expect(count('test_results', 'id = ?', s.result1)).toBe(1);
    expect(h.store.revision(s.rev1).spec.title).toBe('Spec login-works');
  });

  it('refuses updates of identity and provenance, not only of content', () => {
    const s = seed();
    const update = (sql: string): (() => void) => {
      return () => {
        h.db.sqlite.prepare(sql).run(s.rev1);
      };
    };
    expect(update("update spec_revisions set id = 'rev-new' where id = ?")).toThrow(/immutable/);
    expect(update('update spec_revisions set created_run_id = null where id = ?')).toThrow(
      /immutable/,
    );
    expect(
      update(
        `update spec_revisions set created_run_id = '${s.run2}', created_at = created_at where id = ?`,
      ),
    ).toThrow(/immutable/);
    expect(update("update spec_revisions set spec_json = spec_json || ' ' where id = ?")).toThrow(
      /immutable/,
    );
    // An upsert is an update too.
    expect(() =>
      h.db.sqlite
        .prepare(
          `insert into spec_revisions (${revisionColumns})
           select id, spec_id, revision, spec_json, reason, created_run_id, created_at
           from spec_revisions where id = ?
           on conflict(id) do update set spec_json = '{}'`,
        )
        .run(s.rev1),
    ).toThrow(/spec_revisions rows|immutable/);
    expect(h.store.revision(s.rev1).createdRunId).toBe(s.run1);
  });

  it('refuses to delete, replace or rewrite fingerprints of a stored result', () => {
    const s = seed();
    expect(() =>
      h.db.sqlite.prepare('delete from locator_fingerprints where result_id = ?').run(s.result1),
    ).toThrow(/locator_fingerprints rows/);
    expect(() =>
      h.db.sqlite
        .prepare("update locator_fingerprints set fingerprint_json = '{}' where result_id = ?")
        .run(s.result1),
    ).toThrow(/locator_fingerprints rows/);
    expect(() =>
      h.db.sqlite
        .prepare(
          `insert or replace into locator_fingerprints
             (id, spec_revision_id, result_id, step_index, fingerprint_json, created_at)
           select id, spec_revision_id, result_id, step_index, '{}', created_at
           from locator_fingerprints where result_id = ?`,
        )
        .run(s.result1),
    ).toThrow(/locator_fingerprints rows/);
    expect(h.store.fingerprintFor(s.rev1, 2)).toEqual(fingerprint());
  });

  it('still deletes a whole run: its results and fingerprints go, revisions stay', () => {
    const s = seed();
    h.db.sqlite.prepare('delete from runs where id = ?').run(s.run1);
    expect(count('test_results', 'run_id = ?', s.run1)).toBe(0);
    expect(count('locator_fingerprints')).toBe(0);
    expect(h.store.revision(s.rev1).createdRunId).toBeNull();
    h.db.sqlite.prepare('delete from runs where id = ?').run(s.run2);
    expect(h.store.revision(s.rev2).createdRunId).toBeNull();
    expect(h.store.revisions(s.specId).map((r) => r.id)).toEqual([s.rev1, s.rev2]);
    expect(h.store.spec(s.specId).currentRevisionId).toBe(s.rev2);
  });

  it('still deletes a whole project with its runs, specs and revisions', () => {
    seed();
    h.db.sqlite.prepare('delete from projects where id = ?').run(h.projectId);
    for (const table of [
      'runs',
      'test_specs',
      'spec_revisions',
      'test_results',
      'locator_fingerprints',
    ]) {
      expect(count(table)).toBe(0);
    }
  });
});

interface Journal {
  entries: { tag: string; when: number }[];
}

describe('migration 0003 on an existing Phase 2 database', () => {
  it('adds the guards, keeps the rows, and still lets runs be deleted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-guard-'));
    try {
      const journal = JSON.parse(
        readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
      ) as Journal;
      const before = journal.entries.filter((e) => e.tag < '0003');
      expect(before.map((e) => e.tag)).toEqual([
        '0000_init',
        '0001_finding_owner_checks',
        '0002_spec_lifecycle',
      ]);
      const oldFolder = join(dir, 'migrations-0002');
      cpSync(MIGRATIONS_FOLDER, oldFolder, { recursive: true });
      writeFileSync(
        join(oldFolder, 'meta', '_journal.json'),
        JSON.stringify({ ...journal, entries: before }),
      );

      const filePath = join(dir, 'verdict.db');
      const old = createDatabase({ filePath, migrationsFolder: oldFolder });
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
        .run(JSON.stringify(makeSpec('login-works')));
      old.sqlite.exec(`
        update test_specs set current_revision_id = 'rev-1' where id = 'spec-1';
        insert into test_results (id, run_id, spec_revision_id, status, attempts, action_history_json, healed)
          values ('result-old', 'run-old', 'rev-1', 'passed', 1, '[]', 0);
      `);
      old.sqlite
        .prepare(
          `insert into locator_fingerprints (id, spec_revision_id, result_id, step_index, fingerprint_json, created_at)
           values ('fp-1', 'rev-1', 'result-old', 2, ?, 10)`,
        )
        .run(JSON.stringify(fingerprint()));
      // Before 0003 only content updates of revisions are refused.
      expect(
        old.sqlite
          .prepare("select name from sqlite_master where type = 'trigger' order by name")
          .all(),
      ).toEqual([{ name: 'spec_revisions_immutable' }]);
      old.close();

      const upgraded = createDatabase({ filePath });
      try {
        const applied = upgraded.sqlite
          .prepare('select count(*) as n from "__drizzle_migrations"')
          .get() as { n: number };
        expect(applied.n).toBe(journal.entries.length);
        expect(
          upgraded.sqlite
            .prepare("select name from sqlite_master where type = 'trigger' order by name")
            .all()
            .map((row) => (row as { name: string }).name),
        ).toEqual([
          'consent_history_no_delete',
          'consent_history_no_replace',
          'consent_history_no_update',
          'locator_fingerprints_immutable',
          'locator_fingerprints_no_replace',
          'locator_fingerprints_retained',
          'spec_revisions_immutable',
          'spec_revisions_no_replace',
          'spec_revisions_retained',
        ]);
        expect(() =>
          upgraded.sqlite.prepare("delete from spec_revisions where id = 'rev-1'").run(),
        ).toThrow(/spec_revisions rows/);
        expect(() =>
          upgraded.sqlite
            .prepare("update spec_revisions set id = 'rev-x' where id = 'rev-1'")
            .run(),
        ).toThrow(/immutable/);
        expect(() =>
          upgraded.sqlite.prepare("delete from locator_fingerprints where id = 'fp-1'").run(),
        ).toThrow(/locator_fingerprints rows/);

        const store = new SpecStore(upgraded, { now: () => 30 });
        expect(store.fingerprintFor('rev-1', 2)).toEqual(fingerprint());
        upgraded.sqlite.prepare("delete from runs where id = 'run-old'").run();
        expect(store.revision('rev-1').createdRunId).toBeNull();
        expect(store.fingerprintFor('rev-1', 2)).toBeNull();
        expect(store.spec('spec-1').currentRevisionId).toBe('rev-1');
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
