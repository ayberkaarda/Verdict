import { basename } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { FindingSchema, RunExportSchema, type Finding, type ScannerSummary } from '@verdict/shared';
import { findingMapper } from '../../src/db/mappers/index.js';
import { findings, runs } from '../../src/db/schema.js';
import { evidenceName, exportRun, isInlineEvidence } from '../../src/report/index.js';
import { createRedactor } from '../../src/security/redactor.js';
import {
  DYNAMIC_SECRET,
  PATTERN_SECRET,
  PROJECT_PATH,
  seedHistory,
  type Seeded,
} from '../engine/history-seed.js';

let seeded: Seeded;

beforeEach(async () => {
  seeded = await seedHistory();
});

afterEach(() => {
  seeded.close();
});

function exportOf(runId: string, secrets: string[] = [DYNAMIC_SECRET]) {
  return exportRun(seeded.db, runId, {
    redactor: createRedactor({ dynamicSecrets: secrets }),
    engineVersion: '1.2.3',
    now: 42,
  });
}

describe('exportRun', () => {
  it('exports a run as a schema-valid document without secrets or local paths', () => {
    const document = exportOf(seeded.run2);
    expect(document).not.toBeNull();
    expect(RunExportSchema.parse(document)).toEqual(document);
    const text = JSON.stringify(document);
    expect(text).not.toContain(PATTERN_SECRET);
    expect(text).not.toContain(DYNAMIC_SECRET);
    expect(text).toContain('[REDACTED:dynamic]');
    expect(text).not.toContain(PROJECT_PATH);
    expect(text).not.toContain(basename(seeded.dataDir));
    expect(document?.run).toMatchObject({
      id: seeded.run2,
      project: { id: seeded.projectId, name: 'shop' },
      target: { kind: 'managed', url: null },
      score: { overall: 0.6 },
    });
    expect(document?.exportedAt).toBe(42);
    expect(document?.engineVersion).toBe('1.2.3');
  });

  it('names evidence relative to the run folder and embeds inline evidence', () => {
    const document = exportOf(seeded.run2);
    const evidence = document?.evidence ?? [];
    expect(evidence.map((item) => [item.kind, item.name])).toEqual([
      ['screenshot', 'home-loads/screenshot.jpg'],
      ['console', 'home-loads/console.json'],
      ['aria_snapshot', 'home-loads/aria.yaml'],
      ['stack', null],
      ['screenshot', 'pages/home.jpg'],
    ]);
    expect(evidence[3]?.inline).toEqual({
      file: 'src/server/routes.ts',
      line: 12,
      column: 5,
      source: 'server',
      evidenceId: 'stderr#1',
    });
    expect(document?.pages[0]?.screenshot).toBe('pages/home.jpg');
  });

  it('round-trips the flaky runner finding and the LLM finding through persistence and export', () => {
    const document = exportOf(seeded.run2, []);
    const stored = seeded.db.db
      .select()
      .from(findings)
      .all()
      .map((row) => findingMapper.fromRow(row));
    const runner = stored.find((finding) => finding.id === seeded.findings.runner);
    const exportedRunner = document?.findings.find((f) => f.id === seeded.findings.runner);
    expect(runner).toMatchObject({ source: 'runner', category: 'flaky', severity: 'low' });
    expect(FindingSchema.parse({ ...exportedRunner, runId: seeded.run2 })).toEqual(runner);

    const llm = document?.findings.find((f) => f.id === seeded.findings.llm);
    expect(llm).toMatchObject({
      patchStatus: 'applies',
      observations: [{ evidenceIds: [seeded.evidence.console] }],
      reproductionSteps: ['Open /', 'See the 500'],
    });
    expect(llm?.patchDiff).toContain('+++ b/src/server/routes.ts');
    // The pattern secret in the observation was masked by the second pass.
    expect(llm?.observations[0]?.text).toContain('[REDACTED');
  });

  it('exports the scanner summary and finding verification a run stored', () => {
    const scanner: ScannerSummary = {
      status: 'completed',
      sast: { status: 'completed', filesScanned: 3, filesSkipped: 0 },
      headers: { status: 'completed' },
      verification: { confirmed: 1, rejected: 0, unverified: 0 },
      audit: { status: 'not_run', reason: 'no_consent' },
    };
    seeded.db.db
      .update(runs)
      .set({ scannerJson: JSON.stringify(scanner) })
      .where(eq(runs.id, seeded.run2))
      .run();
    const security: Finding = {
      id: 'finding-security',
      runId: seeded.run2,
      resultId: null,
      pageId: null,
      source: 'scanner',
      severity: 'high',
      confidence: 0.9,
      category: 'security',
      title: 'eval with a non-literal argument',
      observations: [{ text: 'eval(input) on line 3', evidenceIds: ['source:src/run.ts:3'] }],
      hypothesis: 'h',
      recommendation: 'r',
      reproductionSteps: [],
      patchDiff: null,
      patchStatus: 'none',
      files: ['src/run.ts:3:5'],
      critic: {},
      groupKey: 'scanner:code.eval-non-literal:src/run.ts',
      ruleId: 'code.eval-non-literal',
      target: 'src/run.ts',
      verification: 'llm_confirmed',
    };
    seeded.db.db.insert(findings).values(findingMapper.toRow(security)).run();

    const document = exportOf(seeded.run2, []);
    expect(document?.run.scanner).toEqual(scanner);
    const exported = document?.findings.find((f) => f.id === security.id);
    expect(exported?.verification).toBe('llm_confirmed');
    expect(FindingSchema.parse({ ...exported, runId: seeded.run2 })).toStrictEqual(security);
    // Findings and runs without the new data keep them absent, not null.
    const runner = document?.findings.find((f) => f.id === seeded.findings.runner);
    expect(runner).not.toHaveProperty('verification');
    expect(exportOf(seeded.run1, [])?.run).not.toHaveProperty('scanner');
  });

  it('carries only the spec revisions the run executed, and every result', () => {
    // A heal approved after the run creates revision 2; the run still exported revision 1.
    seeded.store.approveHeal(seeded.specs.login);
    const document = exportOf(seeded.run2);
    const login = document?.specs.find((spec) => spec.slug === 'login-works');
    expect(login?.revisions.map((revision) => revision.revision)).toEqual([1]);
    expect(document?.results.map((r) => r.status).sort()).toEqual([
      'failed',
      'flaky',
      'passed',
      'passed',
    ]);
    const flaky = document?.results.find((r) => r.status === 'flaky');
    expect(flaky?.attempts).toBe(2);
    const healed = document?.results.find((r) => r.healed);
    expect(healed?.specId).toBe(seeded.specs.login);
    expect(healed?.heal).toMatchObject({ steps: [{ stepIndex: 2 }] });
  });

  it('masks credentials recognisable only from their key in inline evidence', () => {
    const plain = 'correct-horse-battery';
    seeded.runStore.insertEvidence(seeded.run2, 'result', seeded.results.home2, [
      {
        kind: 'http_response',
        pathOrJson: JSON.stringify({
          request: { url: '/login', body: { user: 'ada', password: plain } },
          headers: [
            { name: 'Authorization', value: `Basic ${plain}-header` },
            { name: 'Accept', value: 'text/html' },
          ],
          nested: [{ api_key: `${plain}-key`, client_secret: { value: `${plain}-deep` } }],
          session_token: `${plain}-session`,
          inputTokens: 12,
        }),
      },
    ]);
    const document = exportOf(seeded.run2, []);
    const text = JSON.stringify(document);
    expect(text).not.toContain(plain);
    const inline = document?.evidence.find((item) => item.kind === 'http_response')?.inline;
    expect(inline).toMatchObject({
      request: { url: '/login', body: { user: 'ada' } },
      headers: [{ name: 'Authorization' }, { name: 'Accept', value: 'text/html' }],
      inputTokens: 12,
    });
  });

  it('returns null for an unknown run', () => {
    expect(exportOf('missing')).toBeNull();
  });
});

describe('evidence names', () => {
  it.each([
    ['/data/runs/r1/slug/screenshot.jpg', 'slug/screenshot.jpg'],
    ['C:\\data\\runs\\r1\\slug\\console.json', 'slug/console.json'],
    ['runs/r1/pages/home.jpg', 'pages/home.jpg'],
    ['/data/runs/r1/../r2/x.json', null],
    ['/data/runs/r2/x.json', null],
    ['/elsewhere/x.json', null],
    ['/data/runs/r1/', null],
  ])('names %j as %j', (stored, name) => {
    expect(evidenceName('r1', stored)).toBe(name);
  });

  it('tells inline JSON from file paths', () => {
    expect(isInlineEvidence('{"a":1}')).toBe(true);
    expect(isInlineEvidence('[]')).toBe(true);
    expect(isInlineEvidence('/data/runs/r1/x.json')).toBe(false);
    expect(isInlineEvidence('C:\\data\\runs\\r1\\x.json')).toBe(false);
  });
});
