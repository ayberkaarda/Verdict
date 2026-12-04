import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabase,
  findingMapper,
  pageMapper,
  projectMapper,
  runMapper,
  schema,
  specRevisionMapper,
  testResultMapper,
  testSpecMapper,
  type DatabaseService,
} from '@verdict/core';
import * as f from './fixtures.js';

/** Inserts a finding row directly, bypassing the mapper's validation. */
function insertRaw(
  database: DatabaseService,
  id: string,
  source: string,
  resultId: string | null,
  pageId: string | null,
): void {
  database.sqlite
    .prepare(
      `insert into findings (id, run_id, result_id, page_id, source, severity, confidence, category,
         title, observations_json, hypothesis, recommendation, reproduction_steps_json, patch_status,
         files_json, critic_json, group_key)
       values (?, ?, ?, ?, ?, 'low', 1, 'functional', 't', '[]', '', '', '[]', 'none', '[]', 'null', 'g')`,
    )
    .run(id, f.run.id, resultId, pageId, source);
}

describe('findings ownership CHECK constraints (migration 0001)', () => {
  let database: DatabaseService;

  beforeEach(() => {
    database = createDatabase({ filePath: ':memory:' });
    database.transaction((tx) => {
      tx.insert(schema.projects).values(projectMapper.toRow(f.project)).run();
      tx.insert(schema.runs).values(runMapper.toRow(f.run)).run();
      tx.insert(schema.pages).values(pageMapper.toRow(f.page)).run();
      tx.insert(schema.testSpecs).values(testSpecMapper.toRow(f.testSpec)).run();
      tx.insert(schema.specRevisions).values(specRevisionMapper.toRow(f.specRevision)).run();
      tx.insert(schema.testResults).values(testResultMapper.toRow(f.testResult)).run();
    });
  });

  afterEach(() => {
    database.close();
  });

  it('rejects a runner finding without a result', () => {
    expect(() => {
      insertRaw(database, 'r1', 'runner', null, null);
    }).toThrow(/CHECK constraint failed: findings_runner_owner_check/);
    expect(() => {
      insertRaw(database, 'r2', 'runner', f.testResult.id, null);
    }).not.toThrow();
  });

  it('rejects a visual finding with a result or without a page', () => {
    expect(() => {
      insertRaw(database, 'v1', 'visual', null, null);
    }).toThrow(/findings_visual_owner_check/);
    expect(() => {
      insertRaw(database, 'v2', 'visual', f.testResult.id, f.page.id);
    }).toThrow(/findings_visual_owner_check/);
    expect(() => {
      insertRaw(database, 'v3', 'visual', null, f.page.id);
    }).not.toThrow();
  });

  it('keeps the rebuilt table usable through the mapper, with its indexes', () => {
    database.db.insert(schema.findings).values(findingMapper.toRow(f.flakyFinding)).run();
    const rows = database.db.select().from(schema.findings).all();
    expect(rows.map((row) => findingMapper.fromRow(row))).toEqual([f.flakyFinding]);
    const indexes = database.sqlite
      .prepare(
        "select name from sqlite_master where type = 'index' and tbl_name = 'findings' order by name",
      )
      .all()
      .map((row) => (row as { name: string }).name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        'findings_group_key_idx',
        'findings_rule_target_idx',
        'findings_run_id_idx',
      ]),
    );
  });
});
