import { afterEach, describe, expect, it } from 'vitest';
import { computeStoredRunScore, storedScoreInput } from '../../src/analysis/index.js';
import { findings } from '../../src/db/schema.js';
import { seedHistory, type Seeded } from '../engine/history-seed.js';
import type { ScannerSummary } from '@verdict/shared';

let seeded: Seeded | undefined;
afterEach(() => {
  if (seeded === undefined) return;
  seeded.close();
  seeded = undefined;
});

const SCANNER: ScannerSummary = {
  status: 'completed',
  sast: { status: 'completed', filesScanned: 10, filesSkipped: 0 },
  headers: { status: 'completed' },
  verification: { confirmed: 1, rejected: 1, unverified: 1 },
  audit: { status: 'not_run', reason: 'no_consent' },
};

function insertSecurity(
  s: Seeded,
  id: string,
  extra: Partial<typeof findings.$inferInsert> & { ruleId: string; target: string },
): void {
  s.db.db
    .insert(findings)
    .values({
      id,
      runId: s.run2,
      resultId: null,
      pageId: null,
      source: 'scanner',
      severity: 'high',
      confidence: 1,
      category: 'security',
      title: id,
      observationsJson: '[]',
      hypothesis: 'h',
      recommendation: 'r',
      reproductionStepsJson: '[]',
      patchStatus: 'none',
      filesJson: '[]',
      criticJson: '{}',
      groupKey: id,
      verification: 'deterministic',
      ...extra,
    })
    .run();
}

describe('computeStoredRunScore', () => {
  it('returns null for an unknown run', async () => {
    seeded = await seedHistory();
    expect(computeStoredRunScore(seeded.db, 'nope')).toBeNull();
  });

  it('reproduces the stored three-weight score of a Quick run', async () => {
    seeded = await seedHistory();
    const input = storedScoreInput(seeded.db, seeded.run2);
    expect(input?.security).toBeUndefined();
    expect(input?.tests.map((t) => t.priority)).toEqual(['p1', 'p1', 'p1', 'p1']);
    expect(input?.pages).toHaveLength(1);
    const score = computeStoredRunScore(seeded.db, seeded.run2);
    expect(score?.security).toBeNull();
    expect(score?.a11y).toBeCloseTo(0.95);
  });

  it('gives the same score after persist and reload as the live computation (four weights)', async () => {
    seeded = await seedHistory();
    const s = seeded;
    insertSecurity(s, 'f-crit', {
      ruleId: 'secrets.key',
      target: 'src/a.ts',
      severity: 'critical',
    });
    insertSecurity(s, 'f-high1', { ruleId: 'xss.sink', target: 'src/b.ts' });
    insertSecurity(s, 'f-high2', {
      ruleId: 'csp.missing',
      target: 'http://localhost:3000/',
      source: 'scanner',
    });
    insertSecurity(s, 'f-dup', { ruleId: 'xss.sink', target: 'src/b.ts' });
    insertSecurity(s, 'f-rej', {
      ruleId: 'r',
      target: 'src/r.ts',
      severity: 'critical',
      verification: 'llm_rejected',
    });
    insertSecurity(s, 'f-unv', {
      ruleId: 'u',
      target: 'src/u.ts',
      severity: 'critical',
      verification: 'unverified',
    });
    insertSecurity(s, 'f-low', {
      ruleId: 'l',
      target: 'src/l.ts',
      severity: 'critical',
      verification: 'llm_confirmed',
      confidence: 0.79,
    });
    insertSecurity(s, 'f-a11y', {
      ruleId: 'color-contrast',
      target: 'http://localhost:3000/',
      category: 'a11y',
      severity: 'critical',
    });
    s.db.sqlite
      .prepare("update runs set mode = 'standard', scanner_json = ? where id = ?")
      .run(JSON.stringify(SCANNER), s.run2);

    const stored = computeStoredRunScore(s.db, s.run2);
    expect(stored?.security).toBeCloseTo(0.2);

    // Persist the stored score, read it back and compare.
    s.db.sqlite
      .prepare('update runs set score_json = ? where id = ?')
      .run(JSON.stringify(stored), s.run2);
    const row = s.db.sqlite
      .prepare('select score_json as j from runs where id = ?')
      .get(s.run2) as { j: string };
    expect(computeStoredRunScore(s.db, s.run2)).toEqual(JSON.parse(row.j));
  });

  it('makes security n/a for an incomplete scanner', async () => {
    seeded = await seedHistory();
    insertSecurity(seeded, 'f1', { ruleId: 'a', target: 'src/a.ts', severity: 'critical' });
    const incomplete: ScannerSummary = { ...SCANNER, status: 'incomplete', reason: 'deadline' };
    seeded.db.sqlite
      .prepare("update runs set mode = 'deep', scanner_json = ? where id = ?")
      .run(JSON.stringify(incomplete), seeded.run2);
    expect(computeStoredRunScore(seeded.db, seeded.run2)?.security).toBeNull();
  });

  it('uses the stored mode: Quick keeps three weights', async () => {
    seeded = await seedHistory();
    const input = storedScoreInput(seeded.db, seeded.run2);
    expect(input?.security).toBeUndefined();
  });

  it('treats a Standard or Deep run without a scanner summary and a four-weight score as incomplete', async () => {
    seeded = await seedHistory();
    seeded.db.sqlite.prepare("update runs set mode = 'standard' where id = ?").run(seeded.run2);
    // The seeded score_json (0.6 overall) is not what the three-weight formula gives.
    const input = storedScoreInput(seeded.db, seeded.run2);
    expect(input?.security).toEqual({ completed: false, findings: [] });
    expect(computeStoredRunScore(seeded.db, seeded.run2)?.security).toBeNull();
  });

  it('keeps the stored behaviour of a historical Standard run whose score the three-weight formula reproduces', async () => {
    seeded = await seedHistory();
    const quick = computeStoredRunScore(seeded.db, seeded.run2);
    seeded.db.sqlite
      .prepare("update runs set mode = 'deep', score_json = ? where id = ?")
      .run(JSON.stringify(quick), seeded.run2);
    expect(storedScoreInput(seeded.db, seeded.run2)?.security).toBeUndefined();
    expect(computeStoredRunScore(seeded.db, seeded.run2)).toEqual(quick);
  });

  it('keeps a historical Standard run stored without a breakdown on the three weights', async () => {
    seeded = await seedHistory();
    const quick = computeStoredRunScore(seeded.db, seeded.run2);
    expect(quick?.breakdown?.baseWeights.security).toBeNull();
    const legacy: Record<string, unknown> = { ...quick };
    delete legacy['breakdown'];
    seeded.db.sqlite
      .prepare("update runs set mode = 'standard', score_json = ? where id = ?")
      .run(JSON.stringify(legacy), seeded.run2);
    expect(storedScoreInput(seeded.db, seeded.run2)?.security).toBeUndefined();
    expect(computeStoredRunScore(seeded.db, seeded.run2)).toEqual(quick);
  });

  it('stores the counted security entries the reload reproduces', async () => {
    seeded = await seedHistory();
    insertSecurity(seeded, 'f1', { ruleId: 'a', target: 'src/a.ts', severity: 'critical' });
    insertSecurity(seeded, 'f2', { ruleId: 'a', target: 'src/a.ts', severity: 'critical' });
    seeded.db.sqlite
      .prepare("update runs set mode = 'standard', scanner_json = ? where id = ?")
      .run(JSON.stringify(SCANNER), seeded.run2);
    const score = computeStoredRunScore(seeded.db, seeded.run2);
    expect(score?.breakdown?.security).toEqual({
      completed: true,
      penalty: 0.4,
      counted: [{ ruleId: 'a', target: 'src/a.ts', severity: 'critical', penalty: 0.4 }],
      partial: false,
      unverifiedHigh: 0,
    });
  });
});
