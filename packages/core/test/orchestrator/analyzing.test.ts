// ANALYZING in runs (SPEC §4.7, §8): failed results are grouped, diagnosed by the catalog without
// any LLM call, located through correlated server stacks, and only unexplained groups are sent to
// the analyzer role, while the run's counter allows. Model drafts pass the FindingCritic.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Finding, RunEvent, RunSummary } from '@verdict/shared';
import {
  smokeSlug,
  type ActionHistoryEntry,
  type CrawledPage,
  type SpecResult,
} from '../../src/browser/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import { findingMapper } from '../../src/db/mappers/index.js';
import { aiRuns, evidence, findings } from '../../src/db/schema.js';
import type { ProviderProfile } from '../../src/ai/profiles/types.js';
import { RunOrchestrator, type LlmStage, type RunStages } from '../../src/orchestrator/index.js';
import { LlmRun } from '../../src/orchestrator/llm-run.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { startMockServer, type MockServer } from '../ai/providers/mock-server.js';
import {
  fakeBrowser,
  fakePage,
  fakeResult,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
  phases,
} from './fakes.js';
import {
  inferenceKinds,
  localOllama,
  MODEL,
  contentFrame,
  ndjsonDone,
  routeOllama,
  streamOf,
  testLlmStage,
} from './llm-fakes.js';

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;
let server: MockServer;

beforeEach(async () => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  server = await startMockServer();
  await new WorkspaceTrustStore(db).grant(project.root);
});

afterEach(async () => {
  db.close();
  project.cleanup();
  data.cleanup();
  await server.close();
});

const ORIGIN = 'http://localhost:3000';
const site = [
  fakePage(`${ORIGIN}/`),
  fakePage(`${ORIGIN}/about`, { index: 1, depth: 1 }),
  fakePage(`${ORIGIN}/contact`, { index: 2, depth: 1 }),
];

/** Planner and analyzer on two profiles of the same local server. */
function withAnalyzer(): LlmStage {
  const planner = localOllama(server.origin);
  const analyzer: ProviderProfile = { ...planner, id: 'ollama-analyzer', label: 'Analyzer' };
  return testLlmStage({
    profiles: [planner, analyzer],
    roles: {
      planner: { profileId: planner.id, model: MODEL },
      analyzer: { profileId: analyzer.id, model: MODEL },
    },
  });
}

/** A smoke result that failed at its document-status step, with step history around `at`. */
function failed(
  slug: string,
  path: string,
  at: number,
  overrides: Partial<SpecResult>,
): SpecResult {
  const history: ActionHistoryEntry[] = [
    {
      t: at,
      phase: 'before',
      stepIndex: 0,
      action: 'goto',
      target: path,
      ok: null,
      durationMs: null,
    },
    {
      t: at + 5,
      phase: 'after',
      stepIndex: 0,
      action: 'goto',
      target: path,
      ok: true,
      durationMs: 5,
    },
    {
      t: at + 6,
      phase: 'before',
      stepIndex: 1,
      action: 'expect_document_status',
      target: '200-299',
      ok: null,
      durationMs: null,
    },
    {
      t: at + 20,
      phase: 'after',
      stepIndex: 1,
      action: 'expect_document_status',
      target: '200-299',
      ok: false,
      durationMs: 14,
    },
  ];
  return {
    ...fakeResult(slug, 'failed', 'expected document status 2xx'),
    failedStepIndex: 1,
    actionHistory: history,
    finalUrl: `${ORIGIN}${path}`,
    ...overrides,
  };
}

interface RunInput {
  readonly standard?: boolean;
  readonly pages?: readonly CrawledPage[];
  readonly specResult: (slug: string) => SpecResult;
  readonly llm?: LlmStage;
  readonly stages?: (stages: RunStages) => RunStages;
}

async function run(input: RunInput): Promise<{
  summary: RunSummary;
  events: RunEvent[];
  runId: string;
  found: Finding[];
}> {
  const browser = fakeBrowser({ pages: input.pages ?? site, specResult: input.specResult });
  const base = fakeStages(browser.stage).stages;
  const stages = input.stages?.(base) ?? base;
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages: input.llm === undefined ? stages : { ...stages, llm: input.llm },
    workers: 2,
  });
  const events: RunEvent[] = [];
  const handle = await orchestrator.start(
    {
      target: { kind: 'managed', projectPath: project.root },
      mode: input.standard === true ? 'standard' : 'quick',
    },
    (event) => events.push(event),
  );
  const summary = await handle.done;
  const found = db.db
    .select()
    .from(findings)
    .where(eq(findings.runId, handle.runId))
    .all()
    .map((row) => findingMapper.fromRow(row));
  return { summary, events, runId: handle.runId, found };
}

function aiPurposes(runId: string): string[] {
  return db.db
    .select()
    .from(aiRuns)
    .where(eq(aiRuns.runId, runId))
    .all()
    .map((row) => row.purpose);
}

const ABOUT = smokeSlug('/about');

describe('ANALYZING', () => {
  it('diagnoses a refused backend with the catalog and makes no analyze_failure call', async () => {
    routeOllama(server, {});
    const transportFile = join(data.dir, 'about-transport.json');
    const { summary, events, runId, found } = await run({
      llm: withAnalyzer(),
      specResult: (slug) =>
        slug === ABOUT
          ? failed(slug, '/about', Date.now(), {
              transportFailures: [
                {
                  t: Date.now(),
                  url: `${ORIGIN}/api/team`,
                  method: 'GET',
                  resourceType: 'fetch',
                  failure: 'net::ERR_CONNECTION_REFUSED',
                },
              ],
              evidence: [{ kind: 'transport_failure', path: transportFile }],
            })
          : fakeResult(slug, 'passed'),
    });
    expect(summary.status).toBe('completed');
    expect(phases(events)).toEqual(
      expect.arrayContaining(['running:done', 'analyzing:started', 'analyzing:done']),
    );
    expect(inferenceKinds(server)).not.toContain('analyze');
    expect(aiPurposes(runId)).not.toContain('analyze_failure');

    expect(found).toHaveLength(1);
    const finding = found[0];
    expect(finding).toMatchObject({
      source: 'catalog',
      ruleId: 'econnrefused-backend',
      confidence: 0.9,
      target: `${ORIGIN}/about`,
      patchStatus: 'none',
    });
    // The observation cites the stored evidence row of the transport failures.
    const row = db.db.select().from(evidence).where(eq(evidence.pathOrJson, transportFile)).get();
    expect(finding?.observations[0]?.evidenceIds).toEqual([row?.id]);
    expect(summary.findings).toEqual([
      expect.objectContaining({ source: 'catalog', location: 'unknown', id: finding?.id }),
    ]);
    expect(summary.llm?.calls).not.toHaveProperty('analyze_failure');
  });

  it('sends an unexplained group to the analyzer role once and applies the critic', async () => {
    const answer = {
      title: 'Team widget crashes on render',
      severity: 'high',
      confidence: 0.8,
      category: 'frontend',
      observations: [
        { text: 'The console reports the widget failure.', evidenceIds: ['console#1'] },
        { text: 'An invented fact.', evidenceIds: ['nope#9'] },
      ],
      hypothesis: 'The widget reads a field the API no longer returns.',
      affectedFiles: ['server.js', 'missing.ts'],
      recommendation: 'Guard the missing field.',
      patch: '--- a/server.js\n+++ b/server.js\n@@ -1 +1 @@\n-this line is not there\n+fixed\n',
      reproductionSteps: ['Open /about'],
    };
    routeOllama(server, { analyze: [ndjsonDone(JSON.stringify(answer))] });
    const { summary, events, runId, found } = await run({
      llm: withAnalyzer(),
      specResult: (slug) =>
        slug === ABOUT
          ? failed(slug, '/about', Date.now(), {
              consoleErrors: [
                { t: Date.now(), type: 'error', source: 'page', text: 'Widget failed to render' },
              ],
              // The runner stores the console tail of every failure as evidence.
              evidence: [{ kind: 'console', path: join(data.dir, 'about-console.json') }],
            })
          : fakeResult(slug, 'passed'),
    });
    expect(summary.status).toBe('completed');
    expect(inferenceKinds(server).filter((kind) => kind === 'analyze')).toHaveLength(1);
    const rows = db.db.select().from(aiRuns).where(eq(aiRuns.runId, runId)).all();
    const analyze = rows.filter((row) => row.purpose === 'analyze_failure');
    expect(analyze).toHaveLength(1);
    // The analyzer role's own profile is recorded.
    expect(analyze[0]).toMatchObject({ profileId: 'ollama-analyzer', parseOk: true });
    expect(aiPurposes(runId).filter((purpose) => purpose === 'plan')).toHaveLength(1);

    expect(found).toHaveLength(1);
    const finding = found[0];
    expect(finding).toMatchObject({
      source: 'llm',
      title: 'Team widget crashes on render',
      files: ['server.js'],
      patchStatus: 'does_not_apply',
      // 0.8 minus the patch penalty; a verified file survived.
      confidence: 0.6,
    });
    expect(finding?.observations.map((observation) => observation.text)).toEqual([
      'The console reports the widget failure.',
    ]);
    const critic = finding?.critic as {
      analysis: string;
      critic: { observations: { dropped: unknown[] }; files: { dropped: { path: string }[] } };
    };
    expect(critic.analysis).toBe('llm');
    expect(critic.critic.observations.dropped).toHaveLength(1);
    expect(critic.critic.files.dropped.map((file) => file.path)).toEqual(['missing.ts']);
    const event = events.find((candidate) => candidate.type === 'finding');
    expect(event?.type === 'finding' ? event.finding.id : null).toBe(finding?.id);
    expect(summary.llm?.calls).toMatchObject({ analyze_failure: 1 });
  });

  it('keeps adaptive calls reserved when the analyzer receives invalid JSON', async () => {
    routeOllama(server, { analyze: [ndjsonDone('invalid'), ndjsonDone('still invalid')] });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-invoked below with the spied receiver via `.call(this, ...)`.
    const availability = LlmRun.prototype.analysisAvailability;
    const spy = vi.spyOn(LlmRun.prototype, 'analysisAvailability').mockImplementationOnce(
      function (this: LlmRun, reserve) {
        while (this.budget.remaining > 3) this.budget.debit('generate');
        return availability.call(this, reserve);
      },
    );
    try {
      const { summary } = await run({
        standard: true,
        llm: withAnalyzer(),
        specResult: (slug) =>
          slug === smokeSlug('/about')
            ? failed(slug, '/about', Date.now(), {})
            : fakeResult(slug, 'passed'),
      });
      expect(inferenceKinds(server).filter((kind) => kind === 'analyze')).toHaveLength(1);
      expect(summary.llm?.calls).toMatchObject({ analyze_failure: 1 });
    } finally {
      spy.mockRestore();
    }
  });

  it('stops calling the model when the counter is exhausted and reports the rest from evidence', async () => {
    const answer = (title: string): string =>
      JSON.stringify({
        title,
        severity: 'medium',
        confidence: 0.7,
        category: 'frontend',
        observations: [{ text: 'The console reports an error.', evidenceIds: ['console#1'] }],
        hypothesis: 'A rendering error.',
        affectedFiles: [],
        recommendation: 'Fix the component.',
        reproductionSteps: ['Open the page'],
      });
    routeOllama(server, {
      analyze: ['a', 'b', 'c', 'd', 'e'].map((title) => ndjsonDone(answer(title))),
    });
    const paths = ['/', '/about', '/contact', '/p4', '/p5', '/p6'];
    const pages = paths.map((path, index) =>
      fakePage(`${ORIGIN}${path}`, { index, depth: index === 0 ? 0 : 1 }),
    );
    const failing = new Map(paths.slice(1).map((path) => [smokeSlug(path), path]));
    const { summary, events, runId, found } = await run({
      llm: withAnalyzer(),
      pages,
      specResult: (slug) => {
        const path = failing.get(slug);
        return path === undefined
          ? fakeResult(slug, 'passed')
          : failed(slug, path, Date.now(), {
              consoleErrors: [
                { t: Date.now(), type: 'error', source: 'page', text: `Render error on ${path}` },
              ],
            });
      },
    });
    expect(summary.status).toBe('completed');
    // Calibration, plan and generate leave three of the six Quick-mode calls for analysis.
    expect(aiPurposes(runId).filter((purpose) => purpose === 'analyze_failure')).toHaveLength(3);
    expect(found.filter((finding) => finding.source === 'llm')).toHaveLength(3);
    expect(found.filter((finding) => finding.source === 'runner')).toHaveLength(2);
    for (const finding of found.filter((candidate) => candidate.source === 'runner')) {
      expect(finding.critic).toMatchObject({ analysis: 'evidence', failure: 'budget' });
      expect(finding.confidence).toBeLessThanOrEqual(0.2);
    }
    expect(summary.llm?.analysisSlots).toBe(0);
    expect(
      events.some((event) => event.type === 'log' && event.message.includes('no LLM call left')),
    ).toBe(true);
  });

  it('locates a 500 through the stack its service logged and reports an opaque 500 as unknown', async () => {
    writeFileSync(
      join(project.root, 'server.ts'),
      [
        "import express from 'express';",
        'export function buildReport(): never {',
        "  throw new Error('report generation failed');",
        '}',
        '',
      ].join('\n'),
    );
    const at = Date.now();
    const stack = [
      'GET /api/report failed',
      'Error: report generation failed',
      `    at buildReport (${join(project.root, 'server.ts')}:3:9)`,
    ];
    const pages = [...site, fakePage(`${ORIGIN}/report`, { index: 3, depth: 1 })];
    const serverError = (path: string, api: string): Partial<SpecResult> => ({
      httpErrors: [
        {
          t: at + 10,
          url: `${ORIGIN}${api}`,
          method: 'GET',
          status: 500,
          resourceType: 'fetch',
          fromOriginSet: true,
          bodyPreview: 'Internal Server Error',
        },
      ],
      errorMessage: `server error: GET ${ORIGIN}${api} -> 500 on ${path}`,
    });
    const { summary, found } = await run({
      pages,
      specResult: (slug) => {
        if (slug === smokeSlug('/report')) {
          return failed(slug, '/report', at, serverError('/report', '/api/report'));
        }
        if (slug === ABOUT) return failed(slug, '/about', at, serverError('/about', '/api/team'));
        return fakeResult(slug, 'passed');
      },
      stages: (base) => ({
        ...base,
        createApp: (input) => ({
          ...base.createApp(input),
          output: () => [
            {
              name: 'web',
              origins: [ORIGIN],
              lines: stack.map((line, index) => ({ line, at: at + 12 + index, stream: 'stderr' })),
            },
          ],
        }),
      }),
    });
    expect(summary.status).toBe('completed');
    const report = found.find((finding) => finding.target === `${ORIGIN}/report`);
    const about = found.find((finding) => finding.target === `${ORIGIN}/about`);
    // Without a model both are reported from their evidence; the location is the stack's.
    expect(report).toMatchObject({ source: 'runner', category: 'backend', files: ['server.ts'] });
    expect(report?.critic).toMatchObject({ location: 'server.ts:3:9' });
    const located = report?.observations.find((observation) =>
      observation.text.includes('server.ts:3:9'),
    );
    const stackRow = db.db
      .select()
      .from(evidence)
      .where(eq(evidence.id, located?.evidenceIds[0] ?? ''))
      .get();
    expect(stackRow?.kind).toBe('stack');
    expect(JSON.parse(stackRow?.pathOrJson ?? '{}')).toMatchObject({
      locations: [{ file: 'server.ts', line: 3, column: 9, source: 'server' }],
    });
    expect(about?.critic).toMatchObject({ location: 'unknown' });
    expect(about?.files).toEqual([]);
    expect(summary.findings?.map((finding) => finding.location).sort()).toEqual(
      ['server.ts:3:9', 'unknown'].sort(),
    );
  });

  it('reports two failing endpoints of one test as two findings, each naming only its own', async () => {
    writeFileSync(
      join(project.root, 'server.ts'),
      [
        "import express from 'express';",
        'export function buildReport(): never {',
        "  throw new Error('report generation failed');",
        '}',
        '',
      ].join('\n'),
    );
    const at = Date.now();
    const stack = [
      'Unhandled error on GET /api/report',
      'Error: report generation failed',
      `    at buildReport (${join(project.root, 'server.ts')}:3:9)`,
    ];
    const response = (api: string, t: number): SpecResult['httpErrors'][number] => ({
      t,
      url: `${ORIGIN}${api}`,
      method: 'GET',
      status: 500,
      resourceType: 'fetch',
      fromOriginSet: true,
      bodyPreview: null,
    });
    const pages = [...site, fakePage(`${ORIGIN}/report`, { index: 3, depth: 1 })];
    const { summary, found } = await run({
      pages,
      specResult: (slug) =>
        slug === smokeSlug('/report')
          ? failed(slug, '/report', at, {
              // The browser's summary lists every failing endpoint of the step in one message.
              httpErrors: [
                response('/api/report', at + 10),
                response('/api/stats', at + 11),
                response('/api/report', at + 13),
                response('/api/stats', at + 14),
              ],
              errorMessage: `4 server errors: 500 ${ORIGIN}/api/report (x2), 500 ${ORIGIN}/api/stats (x2)`,
            })
          : fakeResult(slug, 'passed'),
      stages: (base) => ({
        ...base,
        createApp: (input) => ({
          ...base.createApp(input),
          output: () => [
            {
              name: 'api',
              origins: [ORIGIN],
              lines: stack.map((line, index) => ({ line, at: at + 12 + index, stream: 'stderr' })),
            },
          ],
        }),
      }),
    });
    expect(summary.status).toBe('completed');
    const text = (finding: Finding): string =>
      [finding.title, ...finding.files, ...finding.observations.map((o) => o.text)].join('\n');
    expect(found).toHaveLength(2);
    const report = found.filter((finding) => text(finding).includes('/api/report'));
    const stats = found.filter((finding) => text(finding).includes('/api/stats'));
    expect(report).toHaveLength(1);
    expect(stats).toHaveLength(1);
    const [reportOnly] = report;
    const [statsOnly] = stats;
    if (reportOnly === undefined || statsOnly === undefined) throw new Error('missing finding');
    expect(text(reportOnly)).not.toContain('/api/stats');
    expect(text(statsOnly)).not.toContain('/api/report');
    expect(report[0]?.critic).toMatchObject({ location: 'server.ts:3:9' });
    expect(stats[0]?.critic).toMatchObject({ location: 'unknown' });
    expect(stats[0]?.files).toEqual([]);
    expect(stats[0]?.title).toContain(`2 server errors: 500 ${ORIGIN}/api/stats (x2)`);
  });

  it('keeps the findings reported so far when the run is cancelled during analysis', async () => {
    const answer = JSON.stringify({
      title: 'First group',
      severity: 'medium',
      confidence: 0.7,
      category: 'frontend',
      observations: [{ text: 'The console reports an error.', evidenceIds: ['console#1'] }],
      hypothesis: 'A rendering error.',
      affectedFiles: [],
      recommendation: 'Fix the component.',
      reproductionSteps: ['Open the page'],
    });
    // The second analysis never completes: only cancel ends it.
    const never = new Promise<void>(() => undefined);
    routeOllama(server, {
      analyze: [
        ndjsonDone(answer),
        streamOf([contentFrame('{"title":')], { gate: { afterFrame: 0, wait: never } }),
      ],
    });
    const browser = fakeBrowser({
      pages: site,
      specResult: (slug) =>
        slug === ABOUT || slug === smokeSlug('/contact')
          ? failed(slug, slug === ABOUT ? '/about' : '/contact', Date.now(), {
              consoleErrors: [
                { t: Date.now(), type: 'error', source: 'page', text: `Render error in ${slug}` },
              ],
            })
          : fakeResult(slug, 'passed'),
    });
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages: { ...fakeStages(browser.stage).stages, llm: withAnalyzer() },
      workers: 2,
    });
    let cancel: () => void = () => undefined;
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      (event) => {
        if (event.type === 'finding') {
          setTimeout(() => {
            cancel();
          }, 50);
        }
      },
    );
    cancel = () => {
      handle.cancel();
    };
    const started = performance.now();
    const summary = await handle.done;
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(summary).toMatchObject({
      status: 'cancelled',
      partial: true,
      partialReason: 'cancelled',
    });
    expect(summary.findings).toHaveLength(1);
    const stored = db.db.select().from(findings).where(eq(findings.runId, handle.runId)).all();
    expect(stored.map((row) => row.title)).toEqual(['First group']);
  });
});
