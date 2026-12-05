// The OpenAPI approval contract (SPEC §9.4): with `openApiApproval: 'answer'` a run carries the
// checklist on a `log` event and waits for `engine.run.openapiApproval.answer` while its other
// tests run; without the option (non-interactive front ends such as the MCP server) it never
// waits and calls nothing. Stored approvals can be listed, reduced and cleared.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { contract, type RunEvent, type RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { runs } from '../../src/db/schema.js';
import { createEngineHandlers, type EngineRunOptions } from '../../src/engine/handlers.js';
import type { BrowserStage } from '../../src/orchestrator/index.js';
import { OpenApiApprovalStore } from '../../src/openapi/approval-store.js';
import {
  fakeBrowser,
  fakePage,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
} from '../orchestrator/fakes.js';
import { operationCalls, startApiServer, type ApiServer } from '../orchestrator/openapi-server.js';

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
  db.close();
  project.cleanup();
  data.cleanup();
  await api.close();
});

function setup(
  options: Partial<EngineRunOptions>,
  onEvent: (event: RunEvent, runId: string) => void,
  /** Browser specs start only once this settles, so the run is busy until then. */
  specGate?: Promise<unknown>,
) {
  let finished: ((summary: RunSummary) => void) | undefined;
  const done = new Promise<RunSummary>((resolve) => {
    finished = resolve;
  });
  const handlers = createEngineHandlers({
    db,
    runs: {
      dataDir: data.dir,
      // Browser work outlasts the answer: the question stays open while tests run.
      stages: fakeStages(
        gated(
          fakeBrowser({ pages: [fakePage(`${api.origin}/`)], specDelayMs: 400 }).stage,
          specGate,
        ),
      ).stages,
      phaseBudgets: { reportMs: 500 },
      ...options,
      onEvent: (event, _seq, runId) => {
        onEvent(event, runId);
        if (event.type === 'run_finished') finished?.(event.summary);
      },
    },
  });
  return { handlers, done };
}

function gated(stage: BrowserStage, gate: Promise<unknown> | undefined): BrowserStage {
  if (gate === undefined) return stage;
  return {
    ...stage,
    runSpec: async (pool, spec, options) => {
      await gate;
      return stage.runSpec(pool, spec, options);
    },
  };
}

const target = () => ({
  kind: 'attach' as const,
  url: `${api.origin}/`,
  projectPath: project.root,
});

describe('engine OpenAPI approval', () => {
  it('only revokes operations from an existing approval', async () => {
    const { handlers, done } = setup({}, () => undefined);
    await handlers['engine.run.start']({ target: target(), mode: 'quick' });
    const summary = await done;
    const projectId = db.db
      .select({ id: runs.projectId })
      .from(runs)
      .where(eq(runs.id, summary.runId))
      .get()?.id;
    if (projectId === null || projectId === undefined) throw new Error('missing project');
    const origin = api.origin;
    const set = (operations: string[]) =>
      handlers['engine.openapi.approvals.set']({ projectId, origin, operations });
    const store = new OpenApiApprovalStore(db);
    await expect(set(['GET /api/health'])).rejects.toThrow(/stored approval/);
    expect(store.get(projectId, origin)).toBeNull();
    store.set(projectId, origin, ['GET /api/health', 'GET /api/items']);
    await expect(set(['GET /api/health', 'GET /api/future'])).rejects.toThrow(/stored approval/);
    expect(store.get(projectId, origin)?.operations).toEqual(['GET /api/health', 'GET /api/items']);
    await expect(set(['GET /api/health'])).resolves.toMatchObject({
      operations: ['GET /api/health'],
    });
    await expect(set([])).resolves.toMatchObject({ operations: [] });
  }, 30_000);

  it('rejects keys outside the pending checklist and runs only the valid answer', async () => {
    let answered: Promise<readonly [{ accepted: boolean }, { accepted: boolean }]> | undefined;
    // The answers arrive while browser tests still run, however long discovery takes.
    let settle: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const { handlers, done } = setup(
      { openApiApproval: 'answer' },
      (event, runId) => {
        const request = event.type === 'log' ? event.openapiApproval : undefined;
        if (request === undefined) return;
        // A front end answers after it showed the checklist.
        answered = new Promise((resolve) => {
          setTimeout(() => {
            const answer = (operations: string[]) =>
              handlers['engine.run.openapiApproval.answer']({
                runId,
                origin: request.origin,
                operations,
              });
            resolve(
              (async () => {
                const invalid = await answer(['GET /api/health', 'GET /api/future']);
                const valid = await answer(['GET /api/health']);
                settle();
                return [invalid, valid] as const;
              })(),
            );
          }, 10);
        });
      },
      gate,
    );
    const started = await handlers['engine.run.start']({ target: target(), mode: 'quick' });
    expect(started.ok).toBe(true);
    const summary = await done;
    await expect(answered).resolves.toEqual([{ accepted: false }, { accepted: true }]);
    expect(operationCalls(api)).toEqual(['GET /api/health']);
    expect(summary.openapi?.approvals).toEqual([{ origin: api.origin, status: 'answered' }]);

    const projectId =
      db.db.select({ id: runs.projectId }).from(runs).where(eq(runs.id, summary.runId)).get()?.id ??
      '';
    const listed = await handlers['engine.openapi.approvals.list']({ projectId });
    expect(contract['engine.openapi.approvals.list'].result.parse(listed).approvals).toMatchObject([
      { origin: api.origin, operations: ['GET /api/health'] },
    ]);
    await expect(
      handlers['engine.openapi.approvals.clear']({ projectId, origin: api.origin }),
    ).resolves.toEqual({ cleared: true });
    await expect(handlers['engine.openapi.approvals.list']({ projectId })).resolves.toEqual({
      approvals: [],
    });
    // A late answer is not accepted.
    await expect(
      handlers['engine.run.openapiApproval.answer']({
        runId: summary.runId,
        origin: api.origin,
        operations: null,
      }),
    ).resolves.toEqual({ accepted: false });
  }, 30_000);

  it('rejects a withdrawn answer before the run finishes', async () => {
    let late: Promise<{ accepted: boolean }> | undefined;
    const { handlers, done } = setup({ openApiApproval: 'answer' }, (event, runId) => {
      if (event.type !== 'log' || !event.message.includes('was approved')) return;
      late = handlers['engine.run.openapiApproval.answer']({
        runId,
        origin: api.origin,
        operations: ['GET /api/health'],
      });
    });
    await handlers['engine.run.start']({ target: target(), mode: 'quick' });
    await done;
    await expect(late).resolves.toEqual({ accepted: false });
  }, 30_000);

  it('never waits without the option: nothing is called and the run completes', async () => {
    const approvals: unknown[] = [];
    const { handlers, done } = setup({}, (event) => {
      if (event.type === 'log' && event.openapiApproval !== undefined) approvals.push(event);
    });
    await handlers['engine.run.start']({ target: target(), mode: 'quick' });
    const summary = await done;
    expect(summary.status).toBe('completed');
    expect(approvals).toHaveLength(1);
    expect(operationCalls(api)).toEqual([]);
    expect(summary.openapi?.approvals[0]?.status).toBe('not_answered');
  }, 30_000);

  it('validates answers: GET keys only, null to skip', () => {
    const params = contract['engine.run.openapiApproval.answer'].params;
    expect(params.safeParse({ runId: 'r', origin: 'http://x', operations: null }).success).toBe(
      true,
    );
    expect(
      params.safeParse({ runId: 'r', origin: 'http://x', operations: ['DELETE /a'] }).success,
    ).toBe(false);
    expect(params.safeParse({ runId: 'r', origin: 'http://x' }).success).toBe(false);
  });
});
