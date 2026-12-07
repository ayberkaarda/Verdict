import { afterEach, describe, expect, it } from 'vitest';
import type { ScannerSummary } from '@verdict/shared';
import {
  computeHealthScore,
  computeStoredRunScore,
  securityScoreInput,
  type SecurityScoreFindingRow,
} from '../../src/analysis/index.js';
import { findings } from '../../src/db/schema.js';
import { seedHistory, type Seeded } from '../engine/history-seed.js';

function probeRow(extra: Partial<SecurityScoreFindingRow> = {}): SecurityScoreFindingRow {
  return {
    source: 'probe',
    category: 'security',
    severity: 'high',
    confidence: 1,
    ruleId: 'probe.cors',
    target: 'http://localhost:3000/api',
    verification: 'deterministic',
    ...extra,
  };
}

const pages = [{ id: 'p', pageError: false, axeStatus: 'ok' as const, axeViolations: [] }];
const tests = Array.from({ length: 3 }, () => ({
  priority: 'p0' as const,
  status: 'passed' as const,
}));
const scorer = (
  rows: SecurityScoreFindingRow[],
  scanner: Parameters<typeof securityScoreInput>[1],
) => computeHealthScore({ tests, pages, security: securityScoreInput(rows, scanner) });

describe('probe findings in the security score', () => {
  it('charges a high and a medium probe finding: 1 - 0.2 - 0.05', () => {
    const score = scorer([probeRow(), probeRow({ severity: 'medium', ruleId: 'probe.cookie' })], {
      status: 'completed',
      probes: { status: 'completed' },
    });
    expect(score.security).toBeCloseTo(0.75);
    expect(score.breakdown?.security?.partial).toBe(false);
    expect(score.breakdown?.security?.probesIncomplete).toBe(false);
  });

  it('ignores probe findings (security n/a) when the scanner is incomplete', () => {
    const input = securityScoreInput([probeRow()], {
      status: 'incomplete',
      probes: { status: 'completed' },
    });
    expect(input?.findings).toEqual([]);
    expect(computeHealthScore({ tests, pages, security: input }).security).toBeNull();
  });

  it('marks incomplete probes partial without making security n/a', () => {
    const score = scorer([probeRow()], { status: 'completed', probes: { status: 'incomplete' } });
    expect(score.security).toBeCloseTo(0.8);
    expect(score.breakdown?.security).toMatchObject({ partial: true, probesIncomplete: true });
    expect(score.breakdown?.security?.unverifiedHigh).toBe(0);
  });

  it('lets not_run probes change nothing', () => {
    const score = scorer([], { status: 'completed', probes: { status: 'not_run' } });
    expect(score.security).toBe(1);
    expect(score.breakdown?.security).toMatchObject({ partial: false, probesIncomplete: false });
  });

  it('keeps the breakdown free of probesIncomplete when the run had no probes', () => {
    const score = scorer([], { status: 'completed' });
    expect(score.breakdown?.security).not.toHaveProperty('probesIncomplete');
  });

  it('does not count an unverified high IDOR finding but marks the score partial', () => {
    const score = scorer(
      [
        probeRow({
          ruleId: 'probe.idor',
          target: 'http://localhost:3000/items/{id}',
          verification: 'unverified',
          confidence: 0.6,
        }),
      ],
      { status: 'completed', probes: { status: 'completed' } },
    );
    expect(score.security).toBe(1);
    expect(score.breakdown?.security).toMatchObject({
      partial: true,
      unverifiedHigh: 1,
      probesIncomplete: false,
    });
  });
});

describe('probe scores after reload', () => {
  let seeded: Seeded | undefined;
  afterEach(() => {
    seeded?.close();
    seeded = undefined;
  });

  const scanner = (probes?: ScannerSummary['probes']): ScannerSummary => ({
    status: 'completed',
    sast: { status: 'completed', filesScanned: 1, filesSkipped: 0 },
    headers: { status: 'completed' },
    verification: { confirmed: 0, rejected: 0, unverified: 0 },
    audit: { status: 'not_run', reason: 'no_consent' },
    ...(probes === undefined ? {} : { probes }),
  });

  async function seed(summary: ScannerSummary): Promise<Seeded> {
    const s = await seedHistory();
    seeded = s;
    s.db.db
      .insert(findings)
      .values({
        id: 'f-probe',
        runId: s.run2,
        resultId: null,
        pageId: null,
        source: 'probe',
        severity: 'high',
        confidence: 1,
        category: 'security',
        title: 'probe',
        observationsJson: '[]',
        hypothesis: 'h',
        recommendation: 'r',
        reproductionStepsJson: '[]',
        patchStatus: 'none',
        filesJson: '[]',
        criticJson: '{}',
        groupKey: 'g',
        verification: 'deterministic',
        ruleId: 'probe.cors',
        target: 'http://localhost:3000/api',
      })
      .run();
    s.db.sqlite
      .prepare("update runs set mode = 'deep', scanner_json = ? where id = ?")
      .run(JSON.stringify(summary), s.run2);
    return s;
  }

  it('reproduces the live score for incomplete probes and for a run without probes', async () => {
    for (const probes of [
      {
        status: 'incomplete' as const,
        reason: 'budget' as const,
        // A probe phase that started had at least one managed or authorised origin.
        origins: [{ origin: 'http://localhost:3000', status: 'managed' as const }],
        probes: [],
        requests: 0,
      },
      undefined,
    ]) {
      const s = await seed(scanner(probes));
      const live = computeStoredRunScore(s.db, s.run2);
      expect(live?.security).toBeCloseTo(0.8);
      expect(live?.breakdown?.security?.partial).toBe(probes !== undefined);
      s.db.sqlite
        .prepare('update runs set score_json = ? where id = ?')
        .run(JSON.stringify(live), s.run2);
      expect(computeStoredRunScore(s.db, s.run2)).toEqual(live);
      s.close();
      seeded = undefined;
    }
  });
});
