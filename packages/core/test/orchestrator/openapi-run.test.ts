// OpenAPI smoke in runs (SPEC §9.4, PHASES Phase 4): the document of an attached service is
// fetched from its well-known path, but no operation is called before the operation set is
// approved; an answer runs exactly the approved operations and is stored; the seeded schema
// mismatch is reported; a kept api_get spec is skipped once its approval is withdrawn or its
// origin is not in the next run's OriginSet; a managed launch runs every eligible GET.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type {
  OpenApiApprovalRequest,
  RunEvent,
  RunSummary,
  RunTarget,
  TestResultSummary,
} from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { runs, testSpecs } from '../../src/db/schema.js';
import { OpenApiApprovalStore } from '../../src/openapi/approval-store.js';
import * as locator from '../../src/openapi/locator.js';
import { RunOrchestrator, type BrowserStage, type RunPrompts } from '../../src/orchestrator/index.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import {
  demoPlan,
  fakeBrowser,
  fakePage,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
} from './fakes.js';
import {
  OPENAPI_DOCUMENT,
  operationCalls,
  startApiServer,
  type ApiServer,
} from './openapi-server.js';

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;
let api: ApiServer;

beforeEach(async () => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  api = await startApiServer();
});

afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  project.cleanup();
  data.cleanup();
  await api.close();
});

interface Outcome {
  readonly summary: RunSummary;
  readonly events: RunEvent[];
  readonly results: Map<string, TestResultSummary>;
  readonly projectId: string;
}

async function attachRun(
  origin: string,
  prompts: RunPrompts = {},
  options: {
    readonly specDelayMs?: number;
    /** Browser specs start only once this settles, so the run is busy until then. */
    readonly specGate?: Promise<unknown>;
  } = {},
): Promise<Outcome> {
  const browser = fakeBrowser({
    pages: [fakePage(`${origin}/`)],
    ...(options.specDelayMs === undefined ? {} : { specDelayMs: options.specDelayMs }),
  });
  const { specGate } = options;
  const stage: BrowserStage =
    specGate === undefined
      ? browser.stage
      : {
          ...browser.stage,
          runSpec: async (pool, spec, runOptions) => {
            await specGate;
            return browser.stage.runSpec(pool, spec, runOptions);
          },
        };
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages: fakeStages(stage).stages,
    workers: 2,
    phaseBudgets: { reportMs: 500 },
  });
  const target: RunTarget = { kind: 'attach', url: `${origin}/`, projectPath: project.root };
  return finish(orchestrator, target, prompts);
}

async function finish(
  orchestrator: RunOrchestrator,
  target: RunTarget,
  prompts: RunPrompts,
): Promise<Outcome> {
  const events: RunEvent[] = [];
  const handle = await orchestrator.start({ target }, (event) => events.push(event), prompts);
  const summary = await handle.done;
  const results = new Map<string, TestResultSummary>();
  for (const event of events) {
    if (event.type === 'test_finished') results.set(event.testId, event.result);
  }
  const row = db.db
    .select({ projectId: runs.projectId })
    .from(runs)
    .where(eq(runs.id, summary.runId))
    .get();
  return { summary, events, results, projectId: row?.projectId ?? '' };
}

function apiResults(results: Map<string, TestResultSummary>): TestResultSummary[] {
  return [...results.values()].filter((result) => result.slug.startsWith('api-get-'));
}

function approvalRequests(events: readonly RunEvent[]): OpenApiApprovalRequest[] {
  return events.flatMap((event) =>
    event.type === 'log' && event.openapiApproval !== undefined ? [event.openapiApproval] : [],
  );
}

describe('OpenAPI smoke: attached service', () => {
  it('bounds stalled OpenAPI discovery on cancellation', async () => {
    let release: (result: locator.LocateResult) => void = () => undefined;
    const discovery = new Promise<locator.LocateResult>((resolve) => {
      release = resolve;
    });
    const locate = vi.spyOn(locator, 'locateOpenApi').mockReturnValueOnce(discovery);
    const stages = fakeStages(fakeBrowser({ pages: [] }).stage).stages;
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const events: RunEvent[] = [];
    const handle = await orchestrator.start(
      { target: { kind: 'attach', url: api.origin } },
      (event) => events.push(event),
    );
    const timeout = Symbol('timeout');
    let timer: NodeJS.Timeout | undefined;
    try {
      await vi.waitFor(() => {
        expect(locate).toHaveBeenCalled();
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'phase', phase: 'crawling', status: 'done' }),
        );
      });
      orchestrator.cancel(handle.runId);
      const result = await Promise.race([
        handle.done,
        new Promise<typeof timeout>((resolve) => {
          timer = setTimeout(() => {
            resolve(timeout);
          }, 1_900);
        }),
      ]);
      expect(result).toMatchObject({ status: 'cancelled', partial: true });
    } finally {
      clearTimeout(timer);
      release({
        documents: [{
          source: { kind: 'service', origin: api.origin, path: '/openapi.json' },
          text: JSON.stringify(OPENAPI_DOCUMENT),
        }],
        failures: [],
      });
      await handle.done;
    }
    expect(approvalRequests(events)).toEqual([]);
  });

  it('releases a kept GET after its origin is approved again', async () => {
    const first = await attachRun(api.origin, {
      approveOpenApi: () => Promise.resolve(['GET /api/health']),
    });
    new OpenApiApprovalStore(db).clear(first.projectId, api.origin);
    // The answer arrives while browser tests are still running, however long discovery takes:
    // a browser spec cannot finish before the question has been answered.
    let answered: () => void = () => undefined;
    const answer = new Promise<void>((resolve) => {
      answered = resolve;
    });
    const next = await attachRun(
      api.origin,
      {
        approveOpenApi: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
          answered();
          return ['GET /api/health'];
        },
      },
      { specGate: answer },
    );
    expect(apiResults(next.results).map(({ status }) => status)).toEqual(['passed']);
    expect(operationCalls(api)).toEqual(['GET /api/health', 'GET /api/health']);
  }, 30_000);

  it('classifies a GET that passes on retry as flaky', async () => {
    await api.close();
    api = await startApiServer({ transientHealthFailure: true });
    const { results } = await attachRun(api.origin, {
      approveOpenApi: () => Promise.resolve(['GET /api/health']),
    });
    expect(operationCalls(api)).toEqual(['GET /api/health', 'GET /api/health']);
    expect(apiResults(results)).toMatchObject([{ status: 'flaky', attempts: 2 }]);
  }, 30_000);

  it('fetches the document but calls no operation before the operation set is approved', async () => {
    const { summary, events } = await attachRun(api.origin);
    expect(summary.status).toBe('completed');
    expect(api.requests).toContain('GET /openapi.json');
    expect(operationCalls(api)).toEqual([]);
    // The foreign `servers` entry is never contacted: every request reached this server.
    const [request] = approvalRequests(events);
    expect(request?.origin).toBe(api.origin);
    const checklist = new Map(request?.checklist.map((entry) => [entry.key, entry]));
    expect(checklist.get('GET /api/health')?.defaultChecked).toBe(true);
    expect(checklist.get('GET /api/items/{id}')?.defaultChecked).toBe(false);
    expect(checklist.get('POST /api/items')?.ineligible).toBe('not_get');
    expect(summary.openapi).toEqual({
      documents: 1,
      specs: 0,
      approvals: [{ origin: api.origin, status: 'not_answered' }],
    });
  }, 30_000);

  it('withdraws an unanswered question when nothing else is left and asks again next run', async () => {
    let asked = 0;
    const prompts: RunPrompts = {
      approveOpenApi: () => {
        asked += 1;
        return new Promise<never>(() => undefined);
      },
    };
    const first = await attachRun(api.origin, prompts);
    expect(first.summary.status).toBe('completed');
    expect(first.summary.openapi?.approvals[0]?.status).toBe('not_answered');
    const second = await attachRun(api.origin, prompts);
    expect(second.summary.status).toBe('completed');
    expect(asked).toBe(2);
    expect(operationCalls(api)).toEqual([]);
  }, 30_000);

  it('runs only the approved operations, stores the answer and reports the schema mismatch', async () => {
    const approved = ['GET /api/health', 'GET /api/catalog'];
    const { summary, results, projectId } = await attachRun(api.origin, {
      approveOpenApi: (request) => {
        expect(request.checklist.length).toBeGreaterThan(0);
        return Promise.resolve(approved);
      },
    });
    expect(summary.status).toBe('completed');
    expect(operationCalls(api).sort()).toEqual([...approved, 'GET /api/catalog'].sort());
    expect(api.requests).not.toContain('POST /api/items');
    const byPath = new Map(
      apiResults(results).map((result) => [
        result.slug.includes('catalog') ? 'catalog' : 'health',
        result,
      ]),
    );
    expect(byPath.get('health')?.status).toBe('passed');
    expect(byPath.get('catalog')?.status).toBe('failed');
    expect(byPath.get('catalog')?.errorMessage).toMatch(/does not match the documented schema/);
    expect(summary.openapi).toMatchObject({
      documents: 1,
      specs: 2,
      approvals: [{ origin: api.origin, status: 'answered' }],
    });
    expect(new OpenApiApprovalStore(db).get(projectId, api.origin)?.operations).toEqual(
      [...approved].sort(),
    );
    const origins = db.db
      .select({ slug: testSpecs.slug, origin: testSpecs.origin })
      .from(testSpecs)
      .all()
      .filter((row) => row.slug.startsWith('api-get-'));
    expect(origins.every((row) => row.origin === 'openapi')).toBe(true);
  }, 30_000);

  it('skips a kept api_get spec once its approval is withdrawn', async () => {
    const first = await attachRun(api.origin, {
      approveOpenApi: () => Promise.resolve(['GET /api/health']),
    });
    const health = apiResults(first.results)[0];
    expect(health?.status).toBe('passed');
    // Kept after one passing run; the next run uses the stored approval without asking.
    const second = await attachRun(api.origin, {
      approveOpenApi: () => Promise.reject(new Error('must not be asked')),
    });
    expect(second.summary.regression?.kept).toBeGreaterThanOrEqual(1);
    expect(second.summary.openapi?.approvals[0]?.status).toBe('stored');
    expect(second.results.get(health?.slug ?? '')?.status).toBe('passed');

    new OpenApiApprovalStore(db).withdraw(first.projectId, api.origin, ['GET /api/health']);
    const calls = operationCalls(api).length;
    const third = await attachRun(api.origin);
    const skipped = third.results.get(health?.slug ?? '');
    expect(skipped?.status).toBe('skipped');
    expect(skipped?.errorMessage).toMatch(/not in the approved operation set/);
    expect(operationCalls(api)).toHaveLength(calls);
  }, 60_000);

  it("skips a kept api_get spec whose origin is not in the next run's OriginSet", async () => {
    const first = await attachRun(api.origin, {
      approveOpenApi: () => Promise.resolve(['GET /api/health']),
    });
    const slug = apiResults(first.results)[0]?.slug ?? '';
    const other = await startApiServer();
    try {
      const next = await attachRun(other.origin);
      const result = next.results.get(slug);
      expect(result?.status).toBe('skipped');
      expect(result?.errorMessage).toMatch(/not in this run's OriginSet/);
      expect(operationCalls(other)).toEqual([]);
    } finally {
      await other.close();
    }
  }, 60_000);
});

describe('OpenAPI smoke: managed launch of a trusted workspace', () => {
  it('skips a workspace document when the planned API service failed', async () => {
    await new WorkspaceTrustStore(db).grant(project.root);
    await api.close();
    api = await startApiServer({ workspaceDocumentOnly: true });
    writeFileSync(join(project.root, 'openapi.json'), JSON.stringify(OPENAPI_DOCUMENT));
    const origin = api.origin;
    const browser = fakeBrowser({ pages: [fakePage(`${origin}/`)] });
    const web = demoPlan.services[0];
    if (web === undefined) throw new Error('missing web service');
    const stages = fakeStages(
      browser.stage,
      {
        services: [
          {
            name: 'api',
            status: 'failed',
            origin: undefined,
            servesHtml: false,
            error: 'startup failed',
            stderrTail: [],
          },
          { name: 'web', status: 'up', origin, servesHtml: true, error: undefined, stderrTail: [] },
        ],
      },
      { ...demoPlan, kind: 'multi', services: [{ ...web, name: 'api', servesHtml: false }, web] },
    ).stages;
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { events, results } = await finish(
      orchestrator,
      { kind: 'managed', projectPath: project.root },
      {},
    );
    expect(apiResults(results)).toEqual([]);
    expect(operationCalls(api)).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'log',
        message: expect.stringMatching(/openapi\.json.*no verified API service/i) as unknown,
      }),
    );
  }, 30_000);

  it('recognizes a managed origin on the default HTTP port', async () => {
    await new WorkspaceTrustStore(db).grant(project.root);
    const origin = 'http://127.0.0.1';
    vi.spyOn(locator, 'locateOpenApi').mockResolvedValueOnce({
      documents: [
        {
          source: { kind: 'service', origin, path: '/openapi.json' },
          text: JSON.stringify({ ...OPENAPI_DOCUMENT, paths: {} }),
        },
      ],
      failures: [],
    });
    const browser = fakeBrowser({ pages: [fakePage(`${origin}/`)] });
    const stages = fakeStages(browser.stage, {
      services: [
        { name: 'web', status: 'up', origin, servesHtml: true, error: undefined, stderrTail: [] },
      ],
    }).stages;
    const orchestrator = new RunOrchestrator({ db, dataDir: data.dir, stages });
    const { summary } = await finish(
      orchestrator,
      { kind: 'managed', projectPath: project.root },
      {},
    );
    expect(summary.openapi?.approvals).toEqual([{ origin: `${origin}:80`, status: 'managed' }]);
  });

  it('runs every eligible GET operation without asking, and never a POST', async () => {
    await new WorkspaceTrustStore(db).grant(project.root);
    const browser = fakeBrowser({ pages: [fakePage(`${api.origin}/`)] });
    const stages = fakeStages(browser.stage, {
      services: [
        {
          name: 'web',
          status: 'up',
          origin: api.origin,
          servesHtml: true,
          error: undefined,
          stderrTail: [],
        },
      ],
    }).stages;
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages,
      workers: 2,
      phaseBudgets: { reportMs: 500 },
    });
    const { summary, results } = await finish(
      orchestrator,
      { kind: 'managed', projectPath: project.root },
      { approveOpenApi: () => Promise.reject(new Error('must not be asked')) },
    );
    expect(summary.status).toBe('completed');
    expect(summary.openapi?.approvals).toEqual([{ origin: api.origin, status: 'managed' }]);
    expect(operationCalls(api).sort()).toEqual(
      ['GET /api/catalog', 'GET /api/catalog', 'GET /api/health', 'GET /api/items', 'GET /api/items/1'],
    );
    expect(apiResults(results)).toHaveLength(4);
    expect(summary.tests.total).toBe(5);
  }, 30_000);
});
