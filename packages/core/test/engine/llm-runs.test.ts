import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunEvent, RunSummary } from '@verdict/shared';
import { LlmCallBudget } from '../../src/ai/budget.js';
import { DbSettingsStore, ProviderProfileStore } from '../../src/ai/profiles/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import {
  createEngineHandlers,
  createEngineRunStages,
  type LlmFallbackRequest,
} from '../../src/engine/handlers.js';
import { declineAll } from '../../src/policy/confirmation.js';
import type { LlmStage } from '../../src/orchestrator/index.js';
import { InMemorySecretStore, type SecretStore } from '../../src/secrets/secret-store.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { startMockServer } from '../ai/providers/mock-server.js';
import {
  fakeBrowser,
  fakePage,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
} from '../orchestrator/fakes.js';
import { localOllama, MODEL, testLlmStage } from '../orchestrator/llm-fakes.js';

// Desktop runs go through the engine handlers: the LLM stage over the stored roles, and the
// LLM-free fallback decision through the engine's confirmation port (SPEC §3.5, §4.8).

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(async () => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  await new WorkspaceTrustStore(db).grant(project.root);
});

afterEach(() => {
  db.close();
  project.cleanup();
  data.cleanup();
});

async function deadOrigin(): Promise<string> {
  const dead = await startMockServer();
  await dead.close();
  return dead.origin;
}

async function unreachablePlanner(): Promise<LlmStage> {
  const profile = localOllama(await deadOrigin());
  return testLlmStage({
    profiles: [profile],
    roles: { planner: { profileId: profile.id, model: MODEL }, analyzer: null },
  });
}

async function engineRun(
  llm: LlmStage,
  answer?: (request: LlmFallbackRequest) => boolean,
): Promise<{
  summary: RunSummary;
  events: RunEvent[];
  asked: LlmFallbackRequest[];
  runId: string;
}> {
  const asked: LlmFallbackRequest[] = [];
  const events: RunEvent[] = [];
  let finished: ((summary: RunSummary) => void) | undefined;
  const done = new Promise<RunSummary>((resolve) => {
    finished = resolve;
  });
  const base = fakeStages(fakeBrowser({ pages: [fakePage('http://localhost:3000/')] }).stage);
  const handlers = createEngineHandlers({
    db,
    runs: {
      dataDir: data.dir,
      stages: { ...base.stages, llm },
      // A policy-layer port that declines everything never sees the fallback question.
      confirm: declineAll,
      ...(answer === undefined
        ? {}
        : {
            confirmLlmFallback: (request: LlmFallbackRequest) => {
              asked.push(request);
              return Promise.resolve(answer(request));
            },
          }),
      onEvent: (event) => {
        events.push(event);
        if (event.type === 'run_finished') finished?.(event.summary);
      },
    },
  });
  const started = await handlers['engine.run.start']({
    target: { kind: 'managed', projectPath: project.root },
    mode: 'quick',
  });
  if (!started.ok) throw new Error(started.message);
  return { summary: await done, events, asked, runId: started.runId };
}

describe('engine runs with the LLM stage', () => {
  it('asks the front end, naming the run, before continuing without a model', async () => {
    const { summary, asked, runId } = await engineRun(await unreachablePlanner(), () => true);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.runId).toBe(runId);
    expect(asked[0]?.message).toContain('cannot be used');
    expect(summary.status).toBe('completed');
    expect(summary.llm?.status).toBe('unavailable');
  });

  it('stops the run when the front end declines the LLM-free fallback', async () => {
    const { summary, asked } = await engineRun(await unreachablePlanner(), () => false);
    expect(asked).toHaveLength(1);
    expect(summary.status).toBe('failed');
    expect(summary.error).toContain('cannot be used');
  });

  it('continues LLM-free and reports why without a fallback hook', async () => {
    const { summary, events } = await engineRun(await unreachablePlanner());
    expect(summary.status).toBe('completed');
    expect(summary.llm).toMatchObject({ status: 'unavailable', cloudModel: false });
    expect(
      events.some(
        (event) =>
          event.type === 'phase' &&
          event.phase === 'planning' &&
          event.status === 'skipped' &&
          event.llm?.status === 'unavailable',
      ),
    ).toBe(true);
  });
});

describe('createEngineRunStages', () => {
  function storedRoles(): ProviderProfileStore {
    return new ProviderProfileStore(new DbSettingsStore(db), new InMemorySecretStore());
  }

  it('builds the LLM stage over the stored roles', async () => {
    storedRoles().setRole('planner', { profileId: 'ollama', model: MODEL });
    const secrets = new InMemorySecretStore('No keyring in tests');
    const stages = createEngineRunStages({ db, secrets: () => Promise.resolve(secrets) });
    expect(stages.llm).toBeDefined();
    const session = await stages.llm?.open({
      budget: new LlmCallBudget(5),
      onSecret: () => undefined,
    });
    expect(session?.status).toBe('ready');
    expect(session?.roles).toEqual([
      expect.objectContaining({ role: 'planner', profileId: 'ollama', model: MODEL, cloud: false }),
    ]);
  });

  it('refuses a cloud role without consent before opening the keyring', async () => {
    storedRoles().setRole('planner', { profileId: 'openai', model: 'gpt-4.1' });
    let opened = 0;
    const stages = createEngineRunStages({
      db,
      secrets: (): Promise<SecretStore> => {
        opened += 1;
        return Promise.resolve(new InMemorySecretStore());
      },
    });
    const session = await stages.llm?.open({
      budget: new LlmCallBudget(5),
      onSecret: () => undefined,
    });
    expect(session?.status).toBe('unavailable');
    expect(session?.status === 'unavailable' && session.message).toContain('consent');
    expect(stages.llm?.missingConsents()).toEqual(['https://api.openai.com:443']);
    expect(opened).toBe(0);
  });
});
