import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabase, MIGRATIONS_FOLDER, runMapper, schema } from '@verdict/core';
import { run } from './fixtures.js';

interface Journal {
  entries: { tag: string; when: number }[];
}

const journal = JSON.parse(
  readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
) as Journal;

const EXPECTED_TABLES = [
  'ai_runs',
  'calibration',
  'consent_history',
  'evidence',
  'findings',
  'locator_fingerprints',
  'openapi_approvals',
  'pages',
  'projects',
  'run_events',
  'runs',
  'settings',
  'spec_revisions',
  'spec_status_changes',
  'test_results',
  'test_specs',
  'visual_baselines',
  'workspace_trust',
];

const EXPECTED_TRIGGERS = [
  'consent_history_no_delete',
  'consent_history_no_replace',
  'consent_history_no_update',
  'locator_fingerprints_immutable',
  'locator_fingerprints_no_replace',
  'locator_fingerprints_retained',
  'spec_revisions_immutable',
  'spec_revisions_no_replace',
  'spec_revisions_retained',
];

/** Trigger statements by name; checkouts may store the migration files with CRLF line ends. */
function triggerStatements(sqlite: { prepare(sql: string): { all(): unknown[] } }): unknown[] {
  return sqlite
    .prepare("select name, sql from sqlite_master where type = 'trigger' order by name")
    .all()
    .map((row) => {
      const { name, sql } = row as { name: string; sql: string };
      return { name, sql: sql.replaceAll('\r\n', '\n') };
    });
}

describe('DatabaseService', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'verdict-db-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('opens a file in WAL mode with foreign keys on and migrates every table', () => {
    const database = createDatabase({ filePath: join(dir, 'nested', 'verdict.db') });
    try {
      expect(database.pragmas()).toEqual({ journalMode: 'wal', foreignKeys: true });
      const tables = database.sqlite
        .prepare(
          "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%' order by name",
        )
        .all()
        .map((row) => (row as { name: string }).name);
      expect(tables).toEqual(EXPECTED_TABLES);
      const triggers = database.sqlite
        .prepare("select name from sqlite_master where type = 'trigger' order by name")
        .all()
        .map((row) => (row as { name: string }).name);
      expect(triggers).toEqual(EXPECTED_TRIGGERS);
    } finally {
      database.close();
    }
    expect(database.isOpen).toBe(false);
  });

  it('migrates idempotently and a second connection reads the migrated schema', () => {
    const filePath = join(dir, 'verdict.db');
    const first = createDatabase({ filePath });
    first.migrate();
    first.db
      .insert(schema.runs)
      .values(runMapper.toRow({ ...run, projectId: null }))
      .run();
    const second = createDatabase({ filePath });
    try {
      const rows = second.db.select().from(schema.runs).where(eq(schema.runs.id, run.id)).all();
      expect(rows.map((row) => runMapper.fromRow(row))).toEqual([{ ...run, projectId: null }]);
    } finally {
      second.close();
      first.close();
    }
  });

  it('enforces foreign keys and enum CHECK constraints', () => {
    const database = createDatabase({ filePath: ':memory:' });
    try {
      expect(() => database.db.insert(schema.runs).values(runMapper.toRow(run)).run()).toThrow(
        /FOREIGN KEY/,
      );
      const row = { ...runMapper.toRow({ ...run, projectId: null }), mode: 'turbo' as 'quick' };
      expect(() => database.db.insert(schema.runs).values(row).run()).toThrow(/CHECK/);
    } finally {
      database.close();
    }
  });

  it('rejects scanner findings without rule id and target at the SQL level', () => {
    const database = createDatabase({ filePath: ':memory:' });
    try {
      database.db
        .insert(schema.runs)
        .values(runMapper.toRow({ ...run, projectId: null }))
        .run();
      const insert = (ruleId: string | null): void => {
        database.sqlite
          .prepare(
            `insert into findings (id, run_id, source, severity, confidence, category, title,
               observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
               files_json, critic_json, group_key, rule_id, target)
             values (?, ?, 'scanner', 'high', 1, 'config', 't', '[]', '', '', '[]', 'none', '[]',
               'null', 'g', ?, 'src/a.ts')`,
          )
          .run(`f-${String(ruleId)}`, run.id, ruleId);
      };
      expect(() => {
        insert(null);
      }).toThrow(/CHECK/);
      expect(() => {
        insert('rule');
      }).not.toThrow();
    } finally {
      database.close();
    }
  });

  it('upgrades a 0004 database to the scanner schema and keeps findings, indexes and triggers', () => {
    const before = join(dir, 'migrations-0004');
    cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
    const index = journal.entries.findIndex((entry) => entry.tag === '0005_scanner');
    expect(index).toBeGreaterThan(0);
    writeFileSync(
      join(before, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, index) }),
    );
    const filePath = join(dir, 'verdict.db');
    const old = createDatabase({ filePath, migrationsFolder: before });
    old.sqlite
      .prepare(
        `insert into runs (id, project_id, target_json, origins_json, mode, status, phase,
           started_at, partial) values (?, null, '{}', '[]', 'quick', 'completed', 'done', 1, 0)`,
      )
      .run(run.id);
    old.sqlite
      .prepare(
        `insert into findings (id, run_id, source, severity, confidence, category, title,
           observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
           files_json, critic_json, group_key, rule_id, target)
         values ('f-old', ?, 'scanner', 'high', 1, 'a11y', 't', '[]', '', '', '[]', 'none', '[]',
           'null', 'g', 'color-contrast', 'http://localhost:3000/')`,
      )
      .run(run.id);
    old.close();

    const upgraded = createDatabase({ filePath });
    try {
      const { sqlite } = upgraded;
      expect(sqlite.prepare('select id, category, verification from findings').all()).toEqual([
        { id: 'f-old', category: 'a11y', verification: null },
      ]);
      expect(sqlite.prepare('select scanner_json from runs').all()).toEqual([
        { scanner_json: null },
      ]);
      const indexes = sqlite
        .prepare(
          "select name from sqlite_master where type = 'index' and tbl_name = 'findings' and sql is not null order by name",
        )
        .all()
        .map((row) => (row as { name: string }).name);
      expect(indexes).toEqual([
        'findings_group_key_idx',
        'findings_rule_target_idx',
        'findings_run_id_idx',
      ]);
      const triggers = sqlite
        .prepare("select name from sqlite_master where type = 'trigger' order by name")
        .all()
        .map((row) => (row as { name: string }).name);
      expect(triggers).toEqual(EXPECTED_TRIGGERS);
      const ddl = (
        sqlite.prepare("select sql from sqlite_master where name = 'findings'").get() as {
          sql: string;
        }
      ).sql;
      for (const constraint of [
        'findings_source_check',
        'findings_severity_check',
        'findings_category_check',
        'findings_patch_status_check',
        'findings_verification_check',
        'findings_confidence_check',
        'findings_scanner_target_check',
        'findings_security_key_check',
        'findings_runner_owner_check',
        'findings_visual_owner_check',
      ]) {
        expect(ddl).toContain(constraint);
      }
      const fks = sqlite.prepare('pragma foreign_key_list(findings)').all() as { table: string }[];
      expect(fks.map((fk) => fk.table).sort()).toEqual(['pages', 'runs', 'test_results']);

      const insert = sqlite.prepare(
        `insert into findings (id, run_id, source, severity, confidence, category, title,
           observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
           files_json, critic_json, group_key, rule_id, target, verification)
         values (?, ?, 'scanner', 'high', 0.7, 'security', 't', '[]', '', '', '[]', 'none', '[]',
           'null', 'g', 'code.eval-non-literal', 'src/a.ts', ?)`,
      );
      expect(() => insert.run('f-new', run.id, 'unverified')).not.toThrow();
      expect(() => insert.run('f-null', run.id, null)).not.toThrow();
      expect(() => insert.run('f-bad', run.id, 'llm')).toThrow(/CHECK/);
      const keyed = sqlite.prepare(
        `insert into findings (id, run_id, source, severity, confidence, category, title,
           observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
           files_json, critic_json, group_key, rule_id, target)
         values (?, ?, 'scanner', 'high', 1, ?, 't', '[]', '', '', '[]', 'none', '[]', 'null',
           'g', ?, ?)`,
      );
      expect(() => keyed.run('f-blank-rule', run.id, 'security', ' ', 'src/a.ts')).toThrow(/CHECK/);
      expect(() => keyed.run('f-blank-target', run.id, 'security', 'r', '')).toThrow(/CHECK/);
      // Legacy a11y scanner findings keep their looser keys.
      expect(() => keyed.run('f-a11y', run.id, 'a11y', ' ', ' ')).not.toThrow();
      expect(() => insert.run('f-orphan', 'no-such-run', 'unverified')).toThrow(/FOREIGN KEY/);
      // Deleting the run still cascades to its findings after the rebuild.
      sqlite.prepare('delete from runs where id = ?').run(run.id);
      expect(sqlite.prepare('select count(*) as n from findings').get()).toEqual({ n: 0 });
    } finally {
      upgraded.close();
    }
  });

  it('upgrades a 0005 database to the probing phase and keeps runs, indexes, keys and triggers', () => {
    const before = join(dir, 'migrations-0005');
    cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
    const index = journal.entries.findIndex((entry) => entry.tag === '0006_probing_phase');
    expect(index).toBeGreaterThan(0);
    writeFileSync(
      join(before, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, index) }),
    );
    const filePath = join(dir, 'verdict.db');
    const old = createDatabase({ filePath, migrationsFolder: before });
    old.sqlite
      .prepare(
        `insert into runs (id, project_id, target_json, origins_json, mode, status, phase,
           started_at, partial, scanner_json)
         values (?, null, '{}', '[]', 'deep', 'completed', 'done', 1, 0, '{"status":"x"}')`,
      )
      .run(run.id);
    expect(() =>
      old.sqlite
        .prepare(
          `insert into runs (id, project_id, target_json, origins_json, mode, status, phase,
             started_at, partial) values ('r-old', null, '{}', '[]', 'deep', 'running',
             'probing', 1, 0)`,
        )
        .run(),
    ).toThrow(/CHECK/);
    old.sqlite
      .prepare(`insert into run_events (run_id, ts, type, payload_json) values (?, 1, 'log', '{}')`)
      .run(run.id);
    old.sqlite
      .prepare(
        `insert into findings (id, run_id, source, severity, confidence, category, title,
           observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
           files_json, critic_json, group_key, rule_id, target, verification)
         values ('f-old', ?, 'scanner', 'high', 1, 'security', 't', '[]', '', '', '[]', 'none',
           '[]', 'null', 'g', 'code.eval', 'src/a.ts', 'deterministic')`,
      )
      .run(run.id);
    const triggerSql = triggerStatements(old.sqlite);
    old.close();

    const upgraded = createDatabase({ filePath });
    try {
      const { sqlite } = upgraded;
      expect(sqlite.prepare('select id, mode, phase, scanner_json from runs').all()).toEqual([
        { id: run.id, mode: 'deep', phase: 'done', scanner_json: '{"status":"x"}' },
      ]);
      // The rebuild kept the child rows of the run (nothing cascaded while `runs` was dropped).
      expect(sqlite.prepare('select id, run_id, verification from findings').all()).toEqual([
        { id: 'f-old', run_id: run.id, verification: 'deterministic' },
      ]);
      expect(sqlite.prepare('select run_id, type from run_events').all()).toEqual([
        { run_id: run.id, type: 'log' },
      ]);
      // The rebuilt table accepts the new phase and still refuses unknown ones.
      sqlite.prepare("update runs set phase = 'probing' where id = ?").run(run.id);
      expect(sqlite.prepare('select phase from runs').get()).toEqual({ phase: 'probing' });
      expect(() =>
        sqlite.prepare("update runs set phase = 'probe' where id = ?").run(run.id),
      ).toThrow(/CHECK/);
      expect(() =>
        sqlite.prepare("update runs set mode = 'turbo' where id = ?").run(run.id),
      ).toThrow(/CHECK/);
      expect(() =>
        sqlite.prepare("update runs set status = 'paused' where id = ?").run(run.id),
      ).toThrow(/CHECK/);
      const ddl = (
        sqlite.prepare("select sql from sqlite_master where name = 'runs'").get() as {
          sql: string;
        }
      ).sql;
      for (const constraint of ['runs_mode_check', 'runs_status_check', 'runs_phase_check']) {
        expect(ddl).toContain(constraint);
      }
      const indexes = sqlite
        .prepare(
          "select name from sqlite_master where type = 'index' and tbl_name = 'runs' and sql is not null",
        )
        .all();
      expect(indexes).toEqual([{ name: 'runs_project_started_idx' }]);
      const fks = sqlite.prepare('pragma foreign_key_list(runs)').all() as {
        table: string;
        on_delete: string;
      }[];
      expect(fks.map((fk) => [fk.table, fk.on_delete])).toEqual([['projects', 'CASCADE']]);
      const triggers = sqlite
        .prepare("select name from sqlite_master where type = 'trigger' order by name")
        .all()
        .map((row) => (row as { name: string }).name);
      expect(triggers).toEqual(EXPECTED_TRIGGERS);
      // The history guards that read `runs` are recreated word for word (later migrations only
      // add their own triggers).
      expect(
        triggerStatements(sqlite).filter(
          (statement) => !(statement as { name: string }).name.startsWith('consent_history_'),
        ),
      ).toEqual(triggerSql);
      expect(sqlite.pragma('foreign_key_check')).toEqual([]);
      expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
      // Child tables still reference the rebuilt table: orphans are refused, deletes cascade.
      expect(() =>
        sqlite
          .prepare(
            `insert into run_events (run_id, ts, type, payload_json)
             values ('no-such-run', 1, 'log', '{}')`,
          )
          .run(),
      ).toThrow(/FOREIGN KEY/);
      sqlite.prepare('delete from runs where id = ?').run(run.id);
      expect(sqlite.prepare('select count(*) as n from findings').get()).toEqual({ n: 0 });
      expect(sqlite.prepare('select count(*) as n from run_events').get()).toEqual({ n: 0 });
    } finally {
      upgraded.close();
    }
  });

  it('upgrades a database created by 0000_init and keeps its rows', () => {
    const initOnly = join(dir, 'migrations-0000');
    cpSync(MIGRATIONS_FOLDER, initOnly, { recursive: true });
    const first = journal.entries[0];
    if (!first) throw new Error('journal has no entries');
    writeFileSync(
      join(initOnly, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: [first] }),
    );
    const filePath = join(dir, 'verdict.db');
    const old = createDatabase({ filePath, migrationsFolder: initOnly });
    // Raw SQL: the current drizzle schema has columns the 0000 tables do not.
    old.sqlite
      .prepare(
        `insert into runs (id, project_id, target_json, origins_json, mode, status, phase,
           started_at, partial) values (?, null, '{}', '[]', 'quick', 'completed', 'done', 1, 0)`,
      )
      .run(run.id);
    old.sqlite
      .prepare(
        `insert into findings (id, run_id, source, severity, confidence, category, title,
           observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
           files_json, critic_json, group_key)
         values ('f1', ?, 'llm', 'low', 0.5, 'functional', 't', '[]', '', '', '[]', 'none', '[]',
           'null', 'g')`,
      )
      .run(run.id);
    old.close();

    const upgraded = createDatabase({ filePath });
    try {
      const applied = upgraded.sqlite
        .prepare('select count(*) as n from "__drizzle_migrations"')
        .get() as { n: number };
      expect(applied.n).toBe(journal.entries.length);
      expect(
        upgraded.db
          .select()
          .from(schema.findings)
          .all()
          .map((row) => row.id),
      ).toEqual(['f1']);
      expect(upgraded.pragmas().foreignKeys).toBe(true);
    } finally {
      upgraded.close();
    }
  });
});

describe('migrations across processes', () => {
  const coreDist = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const child = fileURLToPath(new URL('./fixtures/open-database.mjs', import.meta.url));
  const holderScript = fileURLToPath(
    new URL('./fixtures/hold-migration-lock.mjs', import.meta.url),
  );
  let dir = '';

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  // Spawns child processes; CI runners need more than the 5 s default.
  it('waits for a competing migrator instead of re-applying its migrations', async () => {
    dir = mkdtempSync(join(tmpdir(), 'verdict-db-lock-'));
    const filePath = join(dir, 'verdict.db');
    const holder = spawn(process.execPath, [holderScript, filePath, MIGRATIONS_FOLDER, '1000'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let holderErr = '';
    holder.stderr.on('data', (c: Buffer) => (holderErr += c.toString()));
    const exited = once(holder, 'exit');
    // Wait until the competitor holds its uncommitted migrations.
    await new Promise<void>((resolve, reject) => {
      holder.stdout.on('data', (c: Buffer) => {
        if (c.toString().includes('locked')) resolve();
      });
      holder.once('exit', () => {
        reject(new Error(`holder exited early: ${holderErr}`));
      });
    });
    const database = createDatabase({ filePath, busyTimeoutMs: 10_000 });
    try {
      const applied = database.sqlite
        .prepare('select count(*) as n from "__drizzle_migrations"')
        .get() as { n: number };
      expect(applied.n).toBe(journal.entries.length);
    } finally {
      database.close();
    }
    const [code] = (await exited) as [number | null];
    expect(holderErr).toBe('');
    expect(code).toBe(0);
  }, 30_000);

  it.skipIf(!existsSync(coreDist))(
    'serialises simultaneous first opens of a fresh file',
    async () => {
      dir = mkdtempSync(join(tmpdir(), 'verdict-db-race-'));
      const filePath = join(dir, 'verdict.db');
      const startAt = Date.now() + 1500;
      const children = Array.from({ length: 6 }, () =>
        spawn(process.execPath, [child, pathToFileURL(coreDist).href, filePath, String(startAt)], {
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      );
      const results = await Promise.all(
        children.map(async (proc) => {
          let out = '';
          let err = '';
          proc.stdout.on('data', (c: Buffer) => (out += c.toString()));
          proc.stderr.on('data', (c: Buffer) => (err += c.toString()));
          const [code] = (await once(proc, 'exit')) as [number | null];
          return { code, out, err };
        }),
      );
      for (const result of results) {
        expect(result.err).toBe('');
        expect(result.code).toBe(0);
        expect(JSON.parse(result.out)).toEqual({ n: journal.entries.length });
      }
    },
    30_000,
  );
});
