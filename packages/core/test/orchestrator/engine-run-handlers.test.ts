import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contract, type RunEvent, type RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { createEngineHandlers } from '../../src/engine/handlers.js';
import { fakeBrowser, fakePage, fakeStages, makeDataDir, makeProject, memoryDb } from './fakes.js';

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(() => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
});

afterEach(() => {
  db.close();
  project.cleanup();
  data.cleanup();
});

describe('engine run handlers', () => {
  it('runs through trustStatus → trust → run.start and delivers events', async () => {
    const { stages } = fakeStages(
      fakeBrowser({ pages: [fakePage('http://localhost:3000/')] }).stage,
    );
    const events: { runId: string; seq: number; event: RunEvent }[] = [];
    let finished: ((summary: RunSummary) => void) | undefined;
    const done = new Promise<RunSummary>((resolve) => {
      finished = resolve;
    });
    const handlers = createEngineHandlers({
      db,
      runs: {
        dataDir: data.dir,
        stages,
        onEvent: (event, seq, runId) => {
          events.push({ runId, seq, event });
          if (event.type === 'run_finished') finished?.(event.summary);
        },
      },
    });
    const target = { kind: 'managed', projectPath: project.root } as const;

    const refused = await handlers['engine.run.start']({ target, mode: 'quick' });
    expect(refused).toMatchObject({ ok: false, code: 'workspace_untrusted' });

    const status = await handlers['engine.workspace.trustStatus']({ path: project.root });
    expect(contract['engine.workspace.trustStatus'].result.parse(status).state).toBe('untrusted');
    expect(status.scripts.map((script) => script.name)).toEqual(['build', 'dev']);
    expect(status.launchPlan?.services[0]?.name).toBe('demo');

    const trusted = await handlers['engine.workspace.trust']({
      path: project.root,
      scriptsHash: status.scriptsHash,
      lockfileHash: status.lockfileHash,
    });
    expect(trusted.state).toBe('trusted');

    const started = await handlers['engine.run.start']({ target, mode: 'quick' });
    expect(contract['engine.run.start'].result.parse(started).ok).toBe(true);
    const summary = await done;
    expect(summary.status).toBe('completed');
    expect(events.map(({ seq }) => seq)).toEqual(events.map((_, index) => index + 1));
    expect(new Set(events.map(({ runId }) => runId)).size).toBe(1);
    await expect(handlers['engine.run.cancel']({ runId: summary.runId })).resolves.toEqual({
      cancelled: false,
    });
  });

  it('does not record trust for hashes the prompt did not show', async () => {
    const { stages } = fakeStages(fakeBrowser({ pages: [] }).stage);
    const handlers = createEngineHandlers({ db, runs: { dataDir: data.dir, stages } });
    const status = await handlers['engine.workspace.trust']({
      path: project.root,
      scriptsHash: 'sha256:stale',
      lockfileHash: null,
    });
    expect(status.state).toBe('untrusted');
  });

  it('refuses non-loopback attach unless the setting allows it and the run confirms it', async () => {
    const { stages } = fakeStages(fakeBrowser({ pages: [] }).stage);
    const target = { kind: 'attach', url: 'http://192.0.2.10:8080/' } as const;
    const strict = createEngineHandlers({ db, runs: { dataDir: data.dir, stages } });
    await expect(
      strict['engine.run.start']({ target, mode: 'quick', confirmNonLoopback: true }),
    ).resolves.toMatchObject({ ok: false, code: 'non_loopback_refused' });

    const permissive = createEngineHandlers({
      db,
      runs: { dataDir: data.dir, stages, allowNonLoopback: true },
    });
    await expect(permissive['engine.run.start']({ target, mode: 'quick' })).resolves.toMatchObject({
      ok: false,
      code: 'non_loopback_refused',
    });
    await expect(
      permissive['engine.run.start']({ target, mode: 'quick', confirmNonLoopback: true }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('answers run methods with an error when runs are not configured', async () => {
    const handlers = createEngineHandlers({ db });
    await expect(handlers['engine.run.cancel']({ runId: 'x' })).rejects.toThrow(/not available/);
  });
});
