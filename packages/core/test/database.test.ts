import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabase, runMapper, schema } from '@verdict/core';
import { run } from './fixtures.js';

const EXPECTED_TABLES = [
  'ai_runs',
  'calibration',
  'evidence',
  'findings',
  'locator_fingerprints',
  'pages',
  'projects',
  'run_events',
  'runs',
  'settings',
  'spec_revisions',
  'test_results',
  'test_specs',
  'visual_baselines',
  'workspace_trust',
];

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
});
