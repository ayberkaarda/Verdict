import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import {
  aiRunMapper,
  calibrationMapper,
  createDatabase,
  evidenceMapper,
  findingMapper,
  locatorFingerprintMapper,
  pageMapper,
  projectMapper,
  runEventMapper,
  runMapper,
  schema,
  settingMapper,
  specRevisionMapper,
  testResultMapper,
  testSpecMapper,
  visualBaselineMapper,
  workspaceTrustMapper,
  type DatabaseService,
  type RowMapper,
} from '@verdict/core';
import { FindingSchema, RunSchema, type Finding, type Run } from '@verdict/shared';
import * as f from './fixtures.js';

/** A SAST finding the verifier confirmed (category `security`, Phase 5). */
const securityFinding: Finding = {
  ...f.scannerFinding,
  id: 'finding-security',
  severity: 'high',
  confidence: 0.86,
  category: 'security',
  title: 'eval with a non-literal argument',
  groupKey: 'scanner:code.eval-non-literal:src/run.ts',
  ruleId: 'code.eval-non-literal',
  target: 'src/run.ts',
  files: ['src/run.ts:3:5'],
  verification: 'llm_confirmed',
};

/** A SCANNING that finished with the audit not consented. */
const scanner: NonNullable<Run['scanner']> = {
  status: 'completed',
  sast: { status: 'completed', filesScanned: 42, filesSkipped: 1 },
  headers: { status: 'completed' },
  verification: { confirmed: 1, rejected: 1, unverified: 0 },
  audit: {
    status: 'not_run',
    reason: 'no_consent',
    packageManager: 'pnpm',
    registryOrigin: 'https://registry.npmjs.org',
  },
};

/** A Standard run whose SCANNING finished with the audit not consented. */
const scannedRun: Run = { ...f.run, id: 'run-scanned', mode: 'standard', partial: false, scanner };

/** A Deep run that ended in PROBING with probe findings and one origin declined. */
const probedRun: Run = {
  ...scannedRun,
  id: 'run-probed',
  mode: 'deep',
  phase: 'probing',
  partial: true,
  scanner: {
    ...scanner,
    probes: {
      status: 'incomplete',
      reason: 'deadline',
      origins: [
        { origin: 'http://127.0.0.1:3000', status: 'managed' },
        { origin: 'http://127.0.0.1:4000', status: 'declined' },
      ],
      probes: [
        { id: 'verbose_errors', status: 'completed', requests: 7, findings: 1 },
        { id: 'reflected_xss', status: 'incomplete', reason: 'deadline', requests: 3, findings: 0 },
      ],
      requests: 10,
    },
  },
};

function roundTrip<D, R>(name: string, mapper: RowMapper<D, R>, value: D): [string, () => void] {
  return [
    name,
    () => {
      expect(mapper.fromRow(mapper.toRow(value))).toEqual(value);
    },
  ];
}

function one<T>(rows: T[]): T {
  expect(rows).toHaveLength(1);
  return rows[0] as T;
}

const cases: [string, () => void][] = [
  roundTrip('project', projectMapper, f.project),
  roundTrip('workspace trust', workspaceTrustMapper, f.workspaceTrust),
  roundTrip('run', runMapper, f.run),
  roundTrip('run event', runEventMapper, f.runEvent),
  roundTrip('page', pageMapper, f.page),
  roundTrip('test spec', testSpecMapper, f.testSpec),
  roundTrip('spec revision', specRevisionMapper, f.specRevision),
  roundTrip('test result', testResultMapper, f.testResult),
  roundTrip('locator fingerprint', locatorFingerprintMapper, f.locatorFingerprint),
  roundTrip('evidence', evidenceMapper, f.visualDiffEvidence),
  roundTrip('visual baseline', visualBaselineMapper, f.visualBaseline),
  roundTrip('flaky finding', findingMapper, f.flakyFinding),
  roundTrip('visual finding', findingMapper, f.visualFinding),
  roundTrip('llm finding', findingMapper, f.llmFinding),
  roundTrip('scanner finding', findingMapper, f.scannerFinding),
  roundTrip('security finding with verification', findingMapper, securityFinding),
  roundTrip('run with scanner summary', runMapper, scannedRun),
  roundTrip('run with probe summary in the probing phase', runMapper, probedRun),
  roundTrip('ai run', aiRunMapper, f.aiRun),
  roundTrip('calibration', calibrationMapper, f.calibration),
  roundTrip('setting', settingMapper, f.setting),
];

describe('row mappers: domain -> row -> domain', () => {
  it.each(cases)('%s round-trips', (_name, check) => {
    check();
  });

  it('stores JSON columns as text and keeps SQL NULL for absent values', () => {
    const row = runMapper.toRow(f.run);
    expect(typeof row.targetJson).toBe('string');
    expect(JSON.parse(row.originsJson)).toEqual(f.run.origins);
    const projectRow = projectMapper.toRow({ ...f.project, analysis: null });
    expect(projectRow.analysisJson).toBeNull();
    const findingRow = findingMapper.toRow(f.llmFinding);
    expect(JSON.parse(findingRow.observationsJson)).toEqual(f.llmFinding.observations);
    expect(JSON.parse(findingRow.reproductionStepsJson)).toEqual(f.llmFinding.reproductionSteps);
    expect(findingRow.patchDiff).toBe(f.llmFinding.patchDiff);
  });

  it('writes SQL NULL for an absent verification or scanner summary and reads it back as absent', () => {
    const findingRow = findingMapper.toRow(f.llmFinding);
    expect(findingRow.verification).toBeNull();
    expect(findingMapper.fromRow(findingRow).verification).toBeUndefined();
    expect(findingMapper.toRow({ ...f.llmFinding, verification: null }).verification).toBeNull();
    expect(findingMapper.toRow(securityFinding).verification).toBe('llm_confirmed');

    const runRow = runMapper.toRow(f.run);
    expect(runRow.scannerJson).toBeNull();
    expect(runMapper.fromRow(runRow).scanner).toBeUndefined();
    expect(runMapper.toRow({ ...f.run, scanner: null }).scannerJson).toBeNull();
    expect(JSON.parse(runMapper.toRow(scannedRun).scannerJson ?? 'null')).toEqual(
      scannedRun.scanner,
    );
  });

  it('canonicalises an absent or explicit-null verification and scanner summary to absence', () => {
    for (const input of [f.llmFinding, { ...f.llmFinding, verification: null }]) {
      const reloaded = findingMapper.fromRow(findingMapper.toRow(input));
      expect(reloaded).toStrictEqual(f.llmFinding);
      expect(reloaded).not.toHaveProperty('verification');
      expect(JSON.stringify(reloaded)).toBe(JSON.stringify(f.llmFinding));
    }
    expect(FindingSchema.parse({ ...f.llmFinding, verification: null })).toStrictEqual(
      f.llmFinding,
    );
    for (const input of [f.run, { ...f.run, scanner: null }]) {
      const reloaded = runMapper.fromRow(runMapper.toRow(input));
      expect(reloaded).toStrictEqual(f.run);
      expect(reloaded).not.toHaveProperty('scanner');
    }
    expect(RunSchema.parse({ ...f.run, scanner: null })).toStrictEqual(f.run);
    expect(runMapper.fromRow(runMapper.toRow(scannedRun))).toStrictEqual(scannedRun);
    expect(findingMapper.fromRow(findingMapper.toRow(securityFinding))).toStrictEqual(
      securityFinding,
    );
  });

  it('refuses a security finding without nonblank score keys', () => {
    expect(() => findingMapper.toRow({ ...securityFinding, target: ' ' })).toThrow();
    expect(() => findingMapper.toRow({ ...securityFinding, ruleId: '' })).toThrow();
    // Legacy a11y scanner findings keep their looser keys.
    expect(() =>
      findingMapper.toRow({ ...f.scannerFinding, category: 'a11y', target: ' ' }),
    ).not.toThrow();
  });

  it('rejects a stored scanner summary or verification outside the schema', () => {
    const runRow = runMapper.toRow(scannedRun);
    expect(() => runMapper.fromRow({ ...runRow, scannerJson: '{"status":"not_run"}' })).toThrow();
    // A stored probe phase that did not run must name its reason.
    const probedRow = runMapper.toRow(probedRun);
    const stored = JSON.parse(probedRow.scannerJson ?? 'null') as Record<string, unknown>;
    const notRun = { status: 'not_run', origins: [], probes: [], requests: 0 };
    expect(() =>
      runMapper.fromRow({
        ...probedRow,
        scannerJson: JSON.stringify({ ...stored, probes: notRun }),
      }),
    ).toThrow();
    const findingRow = findingMapper.toRow(securityFinding);
    expect(() =>
      findingMapper.fromRow({ ...findingRow, verification: 'llm' as 'unverified' }),
    ).toThrow();
  });

  it('rejects a row whose JSON does not match the domain schema', () => {
    const row = findingMapper.toRow(f.llmFinding);
    expect(() =>
      findingMapper.fromRow({ ...row, observationsJson: '[{"text":"x","evidenceIds":[]}]' }),
    ).toThrow();
    expect(() =>
      pageMapper.fromRow({ ...pageMapper.toRow(f.page), axeViolations: '{}' }),
    ).toThrow();
  });
});

describe('row mappers: persist and reload', () => {
  let database: DatabaseService;

  beforeEach(() => {
    database = createDatabase({ filePath: ':memory:' });
  });

  afterEach(() => {
    database.close();
  });

  function seedGraph(): void {
    database.transaction((tx) => {
      tx.insert(schema.projects).values(projectMapper.toRow(f.project)).run();
      tx.insert(schema.workspaceTrust).values(workspaceTrustMapper.toRow(f.workspaceTrust)).run();
      tx.insert(schema.runs).values(runMapper.toRow(f.run)).run();
      tx.insert(schema.runEvents).values(runEventMapper.toRow(f.runEvent)).run();
      tx.insert(schema.pages).values(pageMapper.toRow(f.page)).run();
      tx.insert(schema.testSpecs).values(testSpecMapper.toRow(f.testSpec)).run();
      tx.insert(schema.specRevisions).values(specRevisionMapper.toRow(f.specRevision)).run();
      tx.update(schema.testSpecs)
        .set({ currentRevisionId: f.specRevision.id })
        .where(eq(schema.testSpecs.id, f.testSpec.id))
        .run();
      tx.insert(schema.testResults).values(testResultMapper.toRow(f.testResult)).run();
      tx.insert(schema.locatorFingerprints)
        .values(locatorFingerprintMapper.toRow(f.locatorFingerprint))
        .run();
      tx.insert(schema.findings)
        .values(
          [f.flakyFinding, f.visualFinding, f.llmFinding, f.scannerFinding].map((x) =>
            findingMapper.toRow(x),
          ),
        )
        .run();
      tx.insert(schema.evidence)
        .values([f.visualDiffEvidence, f.llmEvidence].map((x) => evidenceMapper.toRow(x)))
        .run();
      tx.insert(schema.visualBaselines).values(visualBaselineMapper.toRow(f.visualBaseline)).run();
      tx.insert(schema.aiRuns).values(aiRunMapper.toRow(f.aiRun)).run();
      tx.insert(schema.calibration).values(calibrationMapper.toRow(f.calibration)).run();
      tx.insert(schema.settings).values(settingMapper.toRow(f.setting)).run();
    });
  }

  it('reloads every entity unchanged', () => {
    seedGraph();
    const { db } = database;
    expect(projectMapper.fromRow(one(db.select().from(schema.projects).all()))).toEqual(f.project);
    expect(
      workspaceTrustMapper.fromRow(one(db.select().from(schema.workspaceTrust).all())),
    ).toEqual(f.workspaceTrust);
    expect(runMapper.fromRow(one(db.select().from(schema.runs).all()))).toEqual(f.run);
    expect(runEventMapper.fromRow(one(db.select().from(schema.runEvents).all()))).toEqual(
      f.runEvent,
    );
    expect(pageMapper.fromRow(one(db.select().from(schema.pages).all()))).toEqual(f.page);
    expect(testSpecMapper.fromRow(one(db.select().from(schema.testSpecs).all()))).toEqual({
      ...f.testSpec,
      currentRevisionId: f.specRevision.id,
    });
    expect(specRevisionMapper.fromRow(one(db.select().from(schema.specRevisions).all()))).toEqual(
      f.specRevision,
    );
    expect(testResultMapper.fromRow(one(db.select().from(schema.testResults).all()))).toEqual(
      f.testResult,
    );
    expect(
      locatorFingerprintMapper.fromRow(one(db.select().from(schema.locatorFingerprints).all())),
    ).toEqual(f.locatorFingerprint);
    expect(
      visualBaselineMapper.fromRow(one(db.select().from(schema.visualBaselines).all())),
    ).toEqual(f.visualBaseline);
    expect(aiRunMapper.fromRow(one(db.select().from(schema.aiRuns).all()))).toEqual(f.aiRun);
    expect(calibrationMapper.fromRow(one(db.select().from(schema.calibration).all()))).toEqual(
      f.calibration,
    );
    expect(settingMapper.fromRow(one(db.select().from(schema.settings).all()))).toEqual(f.setting);
  });

  it('round-trips the flaky, visual-diff and LLM findings through the DB and a JSON export', () => {
    seedGraph();
    const { db } = database;
    const findings = db
      .select()
      .from(schema.findings)
      .orderBy(asc(schema.findings.id))
      .all()
      .map((row) => findingMapper.fromRow(row));
    const byId = new Map(findings.map((x) => [x.id, x]));
    for (const expected of [f.flakyFinding, f.visualFinding, f.llmFinding, f.scannerFinding]) {
      const loaded = byId.get(expected.id);
      expect(loaded).toEqual(expected);
      expect(JSON.parse(JSON.stringify(loaded))).toEqual(expected);
    }

    const diff = db
      .select()
      .from(schema.evidence)
      .where(eq(schema.evidence.ownerId, f.page.id))
      .all()
      .map((row) => evidenceMapper.fromRow(row));
    expect(diff).toEqual([f.visualDiffEvidence]);
  });

  it('persists a security finding with its verification and a run with its scanner summary', () => {
    seedGraph();
    const { db, sqlite } = database;
    db.insert(schema.runs).values(runMapper.toRow(scannedRun)).run();
    db.insert(schema.findings)
      .values(findingMapper.toRow({ ...securityFinding, runId: scannedRun.id }))
      .run();
    const run = one(db.select().from(schema.runs).where(eq(schema.runs.id, scannedRun.id)).all());
    expect(runMapper.fromRow(run)).toEqual(scannedRun);
    const finding = one(
      db.select().from(schema.findings).where(eq(schema.findings.id, securityFinding.id)).all(),
    );
    expect(findingMapper.fromRow(finding)).toEqual({ ...securityFinding, runId: scannedRun.id });
    expect(
      sqlite.prepare('select verification from findings where id = ?').get(securityFinding.id),
    ).toEqual({ verification: 'llm_confirmed' });
    expect(() =>
      sqlite
        .prepare("update findings set verification = 'llm' where id = ?")
        .run(securityFinding.id),
    ).toThrow(/CHECK/);
    expect(() =>
      sqlite
        .prepare("update findings set category = 'secrets' where id = ?")
        .run(securityFinding.id),
    ).toThrow(/CHECK/);
  });

  it('deleting a run removes its rows but keeps the approved baseline', () => {
    seedGraph();
    const { db } = database;
    db.delete(schema.runs).where(eq(schema.runs.id, f.run.id)).run();
    expect(db.select().from(schema.findings).all()).toHaveLength(0);
    expect(db.select().from(schema.runEvents).all()).toHaveLength(0);
    expect(db.select().from(schema.evidence).all()).toHaveLength(0);
    const baseline = visualBaselineMapper.fromRow(
      one(db.select().from(schema.visualBaselines).all()),
    );
    expect(baseline).toEqual({ ...f.visualBaseline, approvedRunId: null });
  });
});

describe('row mappers: finding ownership', () => {
  it('toRow refuses a runner finding without a result instead of writing an unreadable row', () => {
    expect(() => findingMapper.toRow({ ...f.flakyFinding, resultId: null })).toThrow(
      /owned by a result/,
    );
  });

  it('toRow refuses a visual finding with a result or without a page', () => {
    expect(() => findingMapper.toRow({ ...f.visualFinding, resultId: f.testResult.id })).toThrow(
      /owned by a page/,
    );
    expect(() => findingMapper.toRow({ ...f.visualFinding, pageId: null })).toThrow(
      /owned by a page/,
    );
  });

  it('toRow validates every mapper, not only findings', () => {
    expect(() => runMapper.toRow({ ...f.run, mode: 'turbo' as 'quick' })).toThrow();
  });
});
