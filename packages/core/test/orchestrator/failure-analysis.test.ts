// FailureAnalysis on its own host: stored evidence is read back only from the run's evidence
// directory, source maps are fetched over the attach run's pinned address and resolved through
// the served web roots, and only citations that name real evidence are persisted.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Finding } from '@verdict/shared';
import {
  buildSmokeSpecs,
  type ActionHistoryEntry,
  type SpecResult,
} from '../../src/browser/index.js';
import type { AnalyzeOutcome } from '../../src/analysis/failure-analyzer.js';
import type { FindingDraft } from '../../src/analysis/finding-schema.js';
import { OriginSet } from '../../src/network/origin-set.js';
import {
  FailureAnalysis,
  UNCITED_CONFIDENCE_CAP,
  type AnalysisCandidate,
  type FailureAnalysisHost,
  type StoredEvidence,
} from '../../src/orchestrator/failure-analysis.js';
import type { AnalyzeInput } from '../../src/orchestrator/llm-run.js';
import { createRedactor } from '../../src/security/redactor.js';
import {
  APP_TS,
  compileTs,
  createWorkspace,
  positionOf,
  type TempWorkspace,
} from '../analysis/stack-mapper/helpers.js';
import { startServer, type TestServer } from '../network/servers.js';
import { fakePage, fakeResult } from './fakes.js';

const redactor = createRedactor({ dynamicSecrets: [] });
const compiled = compileTs(APP_TS);
const throwAt = positionOf(compiled.js, 'new Error');
const sourceThrow = positionOf(APP_TS, 'new Error');

let base: string;
let runDir: string;
let workspace: TempWorkspace;
let app: TestServer;
const files = new Map<string, string>();

beforeAll(async () => {
  app = await startServer((req, res) => {
    const body = files.get((req.url ?? '').split('?')[0] ?? '');
    if (body === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end(body);
  });
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'verdict-analysis-'));
  runDir = join(base, 'data', 'runs', 'run-1');
  mkdirSync(runDir, { recursive: true });
  workspace = await createWorkspace();
  workspace.write('web/src/app.ts', APP_TS);
  files.clear();
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  workspace.cleanup();
});

interface Harness {
  readonly host: FailureAnalysisHost;
  readonly reported: { finding: Finding; location: string }[];
  readonly inputs: AnalyzeInput[];
}

function harness(
  origin: string,
  overrides: Partial<FailureAnalysisHost> = {},
  answer: (input: AnalyzeInput) => AnalyzeOutcome | null = () => null,
): Harness {
  const reported: { finding: Finding; location: string }[] = [];
  const inputs: AnalyzeInput[] = [];
  let rows = 0;
  const host: FailureAnalysisHost = {
    runId: 'run-1',
    redactor: () => redactor,
    log: () => undefined,
    insertEvidence: (_resultId, items) =>
      items.map(() => {
        rows += 1;
        return `row-${String(rows)}`;
      }),
    report: (finding, location) => {
      reported.push({ finding, location });
    },
    analyze: (input) => {
      inputs.push(input);
      return Promise.resolve(answer(input));
    },
    analysisAvailability: () => Promise.resolve('ready'),
    services: () => [],
    paths: workspace.policy,
    origins: new OriginSet([origin]),
    loopbackOnly: true,
    frameworks: [],
    evidenceDir: runDir,
    ...overrides,
  };
  return { host, reported, inputs };
}

function history(at: number): ActionHistoryEntry[] {
  return [
    {
      t: at,
      phase: 'before',
      stepIndex: 0,
      action: 'goto',
      target: '/report',
      ok: null,
      durationMs: null,
    },
    {
      t: at + 5,
      phase: 'after',
      stepIndex: 0,
      action: 'goto',
      target: '/report',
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
      t: at + 9,
      phase: 'after',
      stepIndex: 1,
      action: 'expect_document_status',
      target: '200-299',
      ok: false,
      durationMs: 3,
    },
  ];
}

function candidate(
  origin: string,
  overrides: Partial<SpecResult>,
  stored: readonly StoredEvidence[] = [],
): AnalysisCandidate {
  const [spec] = buildSmokeSpecs([fakePage(`${origin}/report`)]);
  if (spec === undefined) throw new Error('no smoke spec');
  const result: SpecResult = {
    ...fakeResult(spec.slug, 'failed', 'page crashed'),
    failedStepIndex: 1,
    actionHistory: history(Date.now()),
    ...overrides,
  };
  return {
    resultId: 'result-1',
    spec,
    result: {
      ...result,
      status: 'failed',
      attempts: 1,
      attemptResults: [result],
      runnerFinding: null,
    },
    evidence: stored,
    target: `${origin}/report`,
    urlPath: '/report',
  };
}

function pageError(origin: string, script: string): SpecResult['pageErrors'][number] {
  return {
    t: Date.now(),
    message: 'exploded 4',
    stack: [
      'Error: exploded 4',
      `    at explode (${origin}${script}:${String(throwAt.line)}:${String(throwAt.column)})`,
    ].join('\n'),
  };
}

async function analyze(h: Harness, candidates: readonly AnalysisCandidate[]): Promise<void> {
  await new FailureAnalysis(h.host).run(candidates, new AbortController().signal, 60_000);
}

describe('FailureAnalysis', () => {
  it('reads the ARIA snapshot only from the run evidence directory', async () => {
    const outside = join(base, 'elsewhere.yml');
    writeFileSync(outside, 'OUTSIDE-THE-RUN');
    const h = harness(app.origin);
    await analyze(h, [
      candidate(app.origin, { evidence: [{ kind: 'aria_snapshot', path: outside }] }),
    ]);
    const evidence = h.inputs[0]?.group.representative.evidence ?? [];
    expect(evidence.some((item) => item.text.includes('OUTSIDE-THE-RUN'))).toBe(false);

    // The same snapshot stored below the run directory is read.
    const inside = join(runDir, 'aria.yml');
    writeFileSync(inside, '- heading "Report"');
    const again = harness(app.origin);
    await analyze(again, [
      candidate(app.origin, { evidence: [{ kind: 'aria_snapshot', path: inside }] }),
    ]);
    const read = again.inputs[0]?.group.representative.evidence ?? [];
    expect(read.find((item) => item.kind === 'aria_snapshot')?.text).toBe('- heading "Report"');
  });

  it('fetches source maps of a pinned attach host over its pinned address', async () => {
    // `.invalid` never resolves: only the pin can reach the app.
    const origin = `http://pinned-app.invalid:${String(app.port)}`;
    files.set('/assets/app.js', `${compiled.js}//# sourceMappingURL=app.js.map\n`);
    files.set(
      '/assets/app.js.map',
      JSON.stringify({ ...compiled.map, sources: [join(workspace.root, 'web', 'src', 'app.ts')] }),
    );
    const h = harness(origin, { hostPins: { 'pinned-app.invalid': '127.0.0.1' } });
    await analyze(h, [candidate(origin, { pageErrors: [pageError(origin, '/assets/app.js')] })]);
    expect(h.reported[0]?.location).toBe(
      `web/src/app.ts:${String(sourceThrow.line)}:${String(sourceThrow.column)}`,
    );
  });

  it('connects a pinned host only to its pinned address, never to what DNS answers', async () => {
    const origin = `http://localhost:${String(app.port)}`;
    files.set('/assets/app.js', `${compiled.js}//# sourceMappingURL=app.js.map\n`);
    files.set(
      '/assets/app.js.map',
      JSON.stringify({ ...compiled.map, sources: [join(workspace.root, 'web', 'src', 'app.ts')] }),
    );
    // The pin names an address nothing listens on for this host: no fallback to DNS.
    const h = harness(origin, { hostPins: { localhost: '127.0.0.2' } });
    await analyze(h, [candidate(origin, { pageErrors: [pageError(origin, '/assets/app.js')] })]);
    expect(h.reported[0]?.location).toBe('unknown');
  });

  it('resolves relative browser map sources through the served web roots', async () => {
    files.set('/assets/app.js', `${compiled.js}//# sourceMappingURL=app.js.map\n`);
    files.set(
      '/assets/app.js.map',
      JSON.stringify({ ...compiled.map, sources: ['../../src/app.ts'] }),
    );
    const h = harness(app.origin, {
      webRoots: () => [
        { origin: app.origin, directory: join(workspace.root, 'web', 'dist') },
        { origin: app.origin, directory: join(workspace.root, 'web') },
      ],
    });
    await analyze(h, [
      candidate(app.origin, { pageErrors: [pageError(app.origin, '/assets/app.js')] }),
    ]);
    expect(h.reported[0]?.location).toBe(
      `web/src/app.ts:${String(sourceThrow.line)}:${String(sourceThrow.column)}`,
    );
  });

  it('correlates a server error by the time its response arrived, not the whole step', async () => {
    workspace.write('api/src/server.ts', APP_TS);
    workspace.write(
      'api/src/long.ts',
      Array.from({ length: 200 }, (_, i) => `// line ${String(i + 1)}`).join('\n'),
    );
    const started = Date.now();
    // A long step: the 500 arrived 10 s after it started.
    const steps = history(started).map((entry, index) =>
      index === 3 ? { ...entry, t: started + 12_000, durationMs: 12_000 } : entry,
    );
    const respondedAt = started + 10_000;
    const stack = (at: number, file: string): { line: string; at: number }[] => [
      { line: 'Error: exploded 4', at },
      {
        line: `    at explode (${file}:${String(sourceThrow.line)}:${String(sourceThrow.column)})`,
        at,
      },
    ];
    const h = harness(app.origin, {
      services: () => [
        {
          name: 'api',
          origins: [app.origin],
          lines: [
            // Logged inside the step but 10 s before the response: another request's stack.
            ...stack(started + 7, join(workspace.root, 'api', 'src', 'long.ts')),
            ...stack(respondedAt - 20, join(workspace.root, 'api', 'src', 'server.ts')),
          ],
        },
      ],
    });
    await analyze(h, [
      candidate(app.origin, {
        actionHistory: steps,
        httpErrors: [
          {
            t: respondedAt,
            url: `${app.origin}/api/report`,
            method: 'GET',
            status: 500,
            resourceType: 'fetch',
            fromOriginSet: true,
            bodyPreview: null,
          },
        ],
      }),
    ]);
    expect(h.reported[0]?.location).toBe(
      `api/src/server.ts:${String(sourceThrow.line)}:${String(sourceThrow.column)}`,
    );
  });

  describe('citations', () => {
    const draft = (observations: FindingDraft['observations']): AnalyzeOutcome => ({
      source: 'llm',
      draft: {
        title: 'The report page crashes',
        severity: 'high',
        confidence: 0.9,
        category: 'frontend',
        observations,
        hypothesis: 'A rendering error.',
        affectedFiles: [],
        recommendation: 'Fix the component.',
        reproductionSteps: ['Open /report'],
      },
      failure: null,
      calls: [],
      evidenceIds: [],
    });
    const crashed = (): AnalysisCandidate =>
      candidate(
        app.origin,
        { consoleErrors: [{ t: Date.now(), type: 'error', source: 'page', text: 'Render error' }] },
        [{ id: 'console-row', kind: 'console', path: '{}' }],
      );

    it('drops citations that name no evidence and caps a finding left without any', async () => {
      // Without a workspace there is no filesystem critic: the citations are still checked.
      const h = harness(app.origin, { paths: undefined }, () =>
        draft([
          { text: 'An invented record shows the crash.', evidenceIds: ['made-up#1'] },
          { text: 'The failing step.', evidenceIds: ['step#2', 'step#9'] },
        ]),
      );
      await analyze(h, [crashed()]);
      const finding = h.reported[0]?.finding;
      expect(finding?.observations.map((o) => o.text)).not.toContain(
        'An invented record shows the crash.',
      );
      const ids = finding?.observations.flatMap((o) => o.evidenceIds) ?? [];
      expect(ids).not.toContain('made-up#1');
      expect(ids).not.toContain('step#9');
      expect(finding?.observations.length).toBeGreaterThan(0);
      expect(finding?.confidence).toBeLessThanOrEqual(UNCITED_CONFIDENCE_CAP);
    });

    it('persists citations of stored evidence as their row ids', async () => {
      const h = harness(app.origin, { paths: undefined }, () =>
        draft([{ text: 'The console reports a render error.', evidenceIds: ['console#1'] }]),
      );
      await analyze(h, [crashed()]);
      const finding = h.reported[0]?.finding;
      expect(finding?.observations).toEqual([
        { text: 'The console reports a render error.', evidenceIds: ['console-row'] },
      ]);
      expect(finding?.confidence).toBeGreaterThan(UNCITED_CONFIDENCE_CAP);
    });
  });
});
