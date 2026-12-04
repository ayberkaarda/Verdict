import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { RunEvent, RunSummary } from '@verdict/shared';
import type { BootstrapAuthOptions, StorageState } from '../../src/auth/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import { runEvents } from '../../src/db/schema.js';
import { RunOrchestrator, type AuthStage } from '../../src/orchestrator/index.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { startMockServer, type MockServer } from '../ai/providers/mock-server.js';
import {
  fakeBrowser,
  fakePage,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
  type FakeBrowserState,
} from './fakes.js';
import {
  doneFrame,
  elementFrames,
  localOllama,
  MODEL,
  routeOllama,
  specJson,
  streamOf,
  testLlmStage,
} from './llm-fakes.js';

// AuthBootstrap inside a run (SPEC §3.3): one login before the first spec that needs it, its state
// handed to exactly the specs that require authentication, and an explicit skip reason otherwise.

const USERNAME = 'qa-runner@example.test';
const PASSWORD = 'Run-Password-4c1e9a';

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

const PRIVATE = specJson({
  slug: 'account-settings',
  title: 'Account settings show the profile',
  path: '/about',
  requiresAuth: true,
});
const PUBLIC = specJson({ slug: 'home-heading', title: 'Home shows its heading', path: '/' });
const LOGIN = JSON.stringify({
  slug: 'login-works',
  title: 'Signing in reaches the dashboard',
  category: 'auth',
  priority: 'p0',
  requiresAuth: false,
  steps: [
    { action: 'goto', path: '/contact' },
    { action: 'fill', target: { by: 'label', text: 'Email' }, value: 'someone@example.test' },
    { action: 'fill', target: { by: 'label', text: 'Password' }, value: 'not-the-real-one' },
    { action: 'click', target: { by: 'role', role: 'button', name: 'Sign in' } },
    { action: 'expect_url', pattern: '/about' },
  ],
});

const STATE: StorageState = {
  cookies: [
    {
      name: 'sid',
      value: 'session-7f3a',
      domain: 'localhost',
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
    },
  ],
  origins: [],
};

interface AuthProbe {
  readonly stage: AuthStage;
  readonly calls: BootstrapAuthOptions[];
}

const GIVEN_LOGIN: AuthStage['loginSpec'] = {
  path: '/contact',
  username: { by: 'label', text: 'Email' },
  password: { by: 'label', text: 'Password' },
};

function authStage(
  result: 'ok' | 'failed',
  loginSpec: AuthStage['loginSpec'] | null = GIVEN_LOGIN,
): AuthProbe {
  const calls: BootstrapAuthOptions[] = [];
  const stage: AuthStage = {
    credentials: {
      load: () => Promise.resolve({ username: USERNAME, password: PASSWORD }),
      persistence: 'session',
    },
    ...(loginSpec === null || loginSpec === undefined ? {} : { loginSpec }),
    bootstrap: async (_pool, options) => {
      calls.push(options);
      // Like the real bootstrap, the credentials are loaded (and so join the redactor) first.
      await options.credentials.load();
      return result === 'ok'
        ? { status: 'ok', storageState: STATE, origins: ['http://localhost:3000'], cookies: 1 }
        : { status: 'failed', message: `invalid password for ${USERNAME}` };
    },
  };
  return { stage, calls };
}

async function run(
  generated: readonly string[],
  auth: AuthStage | undefined,
): Promise<{ summary: RunSummary; events: RunEvent[]; browser: FakeBrowserState; runId: string }> {
  routeOllama(server, { generate: [streamOf([...elementFrames(generated), doneFrame()])] });
  const browser = fakeBrowser({
    pages: [
      fakePage('http://localhost:3000/'),
      fakePage('http://localhost:3000/about', { index: 1, depth: 1, title: `Hi ${USERNAME}` }),
      fakePage('http://localhost:3000/contact', { index: 2, depth: 1 }),
    ],
  });
  const base = fakeStages(browser.stage).stages;
  const llm = testLlmStage({
    profiles: [localOllama(server.origin)],
    roles: { planner: { profileId: 'ollama', model: MODEL }, analyzer: null },
  });
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages: { ...base, llm, ...(auth === undefined ? {} : { auth }) },
    workers: 2,
  });
  const events: RunEvent[] = [];
  const handle = await orchestrator.start(
    { target: { kind: 'managed', projectPath: project.root } },
    (event) => events.push(event),
  );
  const summary = await handle.done;
  return { summary, events, browser: browser.state, runId: handle.runId };
}

function result(events: readonly RunEvent[], slug: string) {
  for (const event of events) {
    if (event.type === 'test_finished' && event.testId === slug) return event.result;
  }
  return undefined;
}

describe('AuthBootstrap in a run', () => {
  it('logs in once and hands the state only to specs that require authentication', async () => {
    const auth = authStage('ok');
    const second = specJson({
      slug: 'account-billing',
      title: 'Billing page lists invoices',
      path: '/about',
      requiresAuth: true,
    });
    const { summary, events, browser, runId } = await run([PRIVATE, PUBLIC, second], auth.stage);

    expect(summary.status).toBe('completed');
    expect(auth.calls).toHaveLength(1);
    expect(auth.calls[0]?.loginSpec).toMatchObject({
      baseUrl: 'http://localhost:3000',
      path: '/contact',
    });
    expect(auth.calls[0]?.originSet.list()).toEqual(['http://localhost:3000']);
    expect(browser.storageStates.get('account-settings')).toEqual(STATE);
    expect(browser.storageStates.get('account-billing')).toEqual(STATE);
    expect(browser.storageStates.get('home-heading')).toBeUndefined();
    for (const [slug, state] of browser.storageStates) {
      if (slug.startsWith('smoke')) expect(state).toBeUndefined();
    }
    expect(result(events, 'account-settings')?.status).toBe('passed');
    // The loaded credentials joined the redactor: the page title holding the username is masked.
    const stored = JSON.stringify(
      db.db.select().from(runEvents).where(eq(runEvents.runId, runId)).all(),
    );
    expect(stored).not.toContain(USERNAME);
    expect(stored).not.toContain(PASSWORD);
    // They were loaded before planning, so the page title reached the planner masked.
    const bodies = server.requests.map((request) => request.body).join('\n');
    expect(bodies).toContain('Hi [REDACTED');
    expect(bodies).not.toContain(USERNAME);
  });

  it('skips the specs that need a login with the reason when the login fails', async () => {
    const auth = authStage('failed');
    const { summary, events, browser } = await run([PRIVATE, PUBLIC], auth.stage);

    expect(summary.status).toBe('completed');
    expect(auth.calls).toHaveLength(1);
    expect(browser.specsRun).not.toContain('account-settings');
    expect(browser.specsRun).toContain('home-heading');
    const skipped = result(events, 'account-settings');
    expect(skipped?.status).toBe('skipped');
    expect(skipped?.errorMessage).toContain('login failed');
    expect(JSON.stringify(events)).not.toContain(USERNAME);
  });

  it('skips the specs that need a login when no credentials are configured', async () => {
    const { events, browser } = await run([PRIVATE, PUBLIC], undefined);
    expect(browser.specsRun).not.toContain('account-settings');
    const skipped = result(events, 'account-settings');
    expect(skipped?.status).toBe('skipped');
    expect(skipped?.errorMessage).toContain('no test credentials');
  });

  it("takes the login from the generator's auth spec when none was given", async () => {
    const auth = authStage('ok', null);
    const { browser } = await run([LOGIN, PRIVATE], auth.stage);

    expect(auth.calls).toHaveLength(1);
    expect(auth.calls[0]?.loginSpec).toMatchObject({
      baseUrl: 'http://localhost:3000',
      path: '/contact',
      username: { by: 'label', text: 'Email' },
      password: { by: 'label', text: 'Password' },
      submit: { by: 'role', role: 'button', name: 'Sign in' },
      successUrl: '/about',
    });
    expect(browser.storageStates.get('account-settings')).toEqual(STATE);
    // The login spec itself runs like any other test, unauthenticated.
    expect(browser.storageStates.get('login-works')).toBeUndefined();
  });
});
