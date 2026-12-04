import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunEvent, RunSummary } from '@verdict/shared';
import { LlmCallBudget } from '../../src/ai/budget.js';
import { DbSettingsStore, ProviderProfileStore } from '../../src/ai/profiles/index.js';
import { TestCredentialStore } from '../../src/auth/index.js';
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

  it('stops the run as cancelled, with the reason, when the front end declines', async () => {
    const { summary, asked } = await engineRun(await unreachablePlanner(), () => false);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.remainingMs).toBeGreaterThan(0);
    expect(summary.status).toBe('cancelled');
    expect(summary.partialReason).toBe('cancelled');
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

describe('engine runs waiting for the front end fallback answer', () => {
  type Handlers = ReturnType<typeof createEngineHandlers>;

  async function answeredRun(options: {
    readonly proceed?: boolean;
    readonly totalMs?: number;
  }): Promise<{
    summary: RunSummary;
    handlers: Handlers;
    runId: string;
    timedOut: LlmFallbackRequest[];
    answers: boolean[];
  }> {
    const llm = await unreachablePlanner();
    const timedOut: LlmFallbackRequest[] = [];
    const answers: boolean[] = [];
    let finished: ((summary: RunSummary) => void) | undefined;
    const done = new Promise<RunSummary>((resolve) => {
      finished = resolve;
    });
    const live: { handlers?: Handlers; runId?: string } = {};
    const answer = async (): Promise<void> => {
      const { proceed } = options;
      const { handlers, runId } = live;
      if (proceed === undefined || handlers === undefined || runId === undefined) return;
      // The question is registered just after the event that shows the dialog.
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = await handlers['engine.run.llmFallback.answer']({ runId, proceed });
        answers.push(result.accepted);
        if (result.accepted) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const base = fakeStages(fakeBrowser({ pages: [fakePage('http://localhost:3000/')] }).stage);
    const handlers = createEngineHandlers({
      db,
      runs: {
        dataDir: data.dir,
        stages: { ...base.stages, llm },
        confirmLlmFallback: 'answer',
        onLlmFallbackTimeout: (request) => {
          timedOut.push(request);
        },
        ...(options.totalMs === undefined
          ? {}
          : { totalMs: options.totalMs, phaseBudgets: { reportMs: 200 } }),
        onEvent: (event) => {
          if (
            event.type === 'phase' &&
            event.phase === 'planning' &&
            event.llm?.status === 'unavailable'
          ) {
            void answer();
          }
          if (event.type === 'run_finished') finished?.(event.summary);
        },
      },
    });
    live.handlers = handlers;
    const started = await handlers['engine.run.start']({
      target: { kind: 'managed', projectPath: project.root },
      mode: 'quick',
    });
    if (!started.ok) throw new Error(started.message);
    const { runId } = started;
    live.runId = runId;
    return { summary: await done, handlers, runId, timedOut, answers };
  }

  it('continues without a model when the front end answers proceed', async () => {
    const { summary, answers, timedOut } = await answeredRun({ proceed: true });
    expect(answers.at(-1)).toBe(true);
    expect(timedOut).toEqual([]);
    expect(summary.status).toBe('completed');
    expect(summary.llm?.status).toBe('unavailable');
  });

  it('ends the run as cancelled, with the reason, when the front end answers stop', async () => {
    const { summary, answers } = await answeredRun({ proceed: false });
    expect(answers.at(-1)).toBe(true);
    expect(summary.status).toBe('cancelled');
    expect(summary.partialReason).toBe('cancelled');
    expect(summary.error).toContain('cannot be used');
  });

  it('continues without a model, with a warning, when no answer comes before the deadline', async () => {
    const { summary, timedOut, runId } = await answeredRun({ totalMs: 2_500 });
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0]?.runId).toBe(runId);
    expect(timedOut[0]?.message).toContain('cannot be used');
    expect(summary.status).toBe('completed');
    expect(summary.llm?.status).toBe('unavailable');
  });

  it('accepts no answer for a run that asked nothing', async () => {
    const { handlers, runId } = await answeredRun({ proceed: true });
    await expect(
      handlers['engine.run.llmFallback.answer']({ runId, proceed: false }),
    ).resolves.toEqual({ accepted: false });
    await expect(
      handlers['engine.run.llmFallback.answer']({ runId: 'no-such-run', proceed: true }),
    ).resolves.toEqual({ accepted: false });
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

  it('hands the saved test credentials to AuthBootstrap, session-only without a keyring', async () => {
    const secrets = new InMemorySecretStore('No keyring in tests');
    await new TestCredentialStore(secrets).set({ username: 'qa@example.test', password: 'pw-1' });
    let opened = 0;
    const stages = createEngineRunStages({
      db,
      secrets: () => {
        opened += 1;
        return Promise.resolve(secrets);
      },
    });
    const credentials = stages.auth?.credentials;
    expect(credentials).toBeDefined();
    // The keyring is opened when a run loads the credentials, not when the stages are built.
    expect(opened).toBe(0);
    await expect(credentials?.load()).resolves.toEqual({
      username: 'qa@example.test',
      password: 'pw-1',
    });
    expect(credentials?.persistence).toBe('session');
    await new TestCredentialStore(secrets).clear();
    const empty = createEngineRunStages({ db, secrets: () => Promise.resolve(secrets) });
    await expect(empty.auth?.credentials.load()).resolves.toBeNull();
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
