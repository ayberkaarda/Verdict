import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CloudConsentStore,
  DbSettingsStore,
  InMemorySecretStore,
  LlmCallBudget,
  ProviderProfileStore,
  type DefaultStagesOptions,
} from '@verdict/core';
import { RunEventSchema, type RunEvent, type RunSummary, type TestSpec } from '@verdict/shared';
import {
  buildAuthStage,
  buildLlmStage,
  childEnvironment,
  openDataDirDatabase,
  parseRoleFlag,
  runCommand,
  type RunCommandIo,
  type RunCommandOptions,
  type RunStages,
} from '@verdict/cli';

type BrowserStage = RunStages['browser'];
type CrawledPage = Parameters<BrowserStage['buildSmokeSpecs']>[0][number];
type BrowserPool = Awaited<ReturnType<BrowserStage['createBrowserPool']>>;

const MODEL = 'qwen2.5-coder:7b';
const ENV_KEY = 'sk-ant-cli-SEEDED-0a1b2c3d4e5f6a7b8c9d';

function page(url: string): CrawledPage {
  return {
    index: 0,
    depth: 0,
    url,
    requestedUrl: url,
    status: 200,
    navigationError: null,
    title: 'Demo',
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    httpErrors: [],
    axe: {
      status: 'ok',
      scanSucceeded: true,
      violations: [],
      byImpact: { minor: 0, moderate: 0, serious: 0, critical: 0 },
    },
    vitals: { lcpMs: null, cls: null, ttfbMs: null },
    screenshotPath: null,
    blocked: [],
    durationMs: 1,
  };
}

function stages(): RunStages {
  const pool = {
    workers: 1,
    closed: false,
    close: () => Promise.resolve(),
  } as unknown as BrowserPool;
  return {
    discover: () =>
      Promise.resolve({
        projectName: 'demo',
        fingerprint: 'sha256:x',
        cacheHit: false,
        routes: ['/', '/about'],
        dynamicSecrets: [],
        launchPlan: {
          kind: 'single',
          services: [
            {
              name: 'web',
              cwd: '.',
              command: { pm: 'npm', verb: 'run', script: 'dev' },
              healthPath: '/',
              servesHtml: true,
            },
          ],
          entryService: 'web',
        },
      }),
    createApp: (input) => ({
      launch: () => {
        input.onStatus({ service: 'web', status: 'up', url: 'http://localhost:4100' });
        return Promise.resolve([
          {
            name: 'web',
            status: 'up',
            origin: 'http://localhost:4100',
            servesHtml: true,
            error: undefined,
            stderrTail: [],
          },
        ]);
      },
      teardown: () => Promise.resolve({ survivors: [], busyPorts: [], unverifiable: 0 }),
    }),
    checkReachable: () => Promise.resolve({ ok: true, status: 200 }),
    browser: {
      createBrowserPool: () => Promise.resolve(pool),
      crawl(_pool, crawlOptions) {
        const pages = [
          page(crawlOptions.startUrl),
          page(new URL('/about', crawlOptions.startUrl).href),
        ];
        for (const crawled of pages) crawlOptions.onPage(crawled);
        return Promise.resolve({ pages, cancelled: false, skippedByLimit: 0, durationMs: 1 });
      },
      buildSmokeSpecs: (pages): TestSpec[] =>
        pages.map((crawled) => {
          const path = new URL(crawled.url).pathname;
          return {
            slug: `smoke${path === '/' ? '-home' : path.replaceAll('/', '-')}`,
            title: `Smoke: ${path}`,
            category: 'smoke',
            priority: 'p1',
            requiresAuth: false,
            origin: 'smoke',
            steps: [{ action: 'goto', path }],
          };
        }),
      runSpec: (_pool, spec) =>
        Promise.resolve({
          slug: spec.slug,
          status: 'passed',
          cancelled: false,
          durationMs: 3,
          failedStepIndex: null,
          errorMessage: null,
          actionHistory: [],
          finalUrl: null,
          documentStatus: 200,
          pageErrors: [],
          consoleErrors: [],
          httpErrors: [],
          transportFailures: [],
          blocked: [],
          evidence: [],
        }),
    },
  };
}

/** A loopback Ollama stand-in answering calibration, plan and generate calls in NDJSON. */
async function ollamaMock(generated?: readonly unknown[]): Promise<{
  origin: string;
  bodies: string[];
  authorizations: (string | undefined)[];
  close: () => Promise<void>;
}> {
  const bodies: string[] = [];
  const authorizations: (string | undefined)[] = [];
  const frame = (content: string, done = false): string =>
    `${JSON.stringify({
      model: MODEL,
      message: { role: 'assistant', content },
      done,
      ...(done ? { eval_count: 300, eval_duration: 1_000_000_000, prompt_eval_count: 200 } : {}),
    })}\n`;
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      if (req.method === 'GET') {
        // The model list (the gate may read it to classify cloud-backed models).
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: MODEL, model: MODEL }] }));
        return;
      }
      bodies.push(body);
      authorizations.push(req.headers.authorization);
      const parsed = JSON.parse(body) as { messages: { role: string; content: string }[] };
      const system = parsed.messages[0]?.content ?? '';
      let text: string;
      if (system.includes('Answer with JSON only')) {
        text = JSON.stringify({ numbers: [1, 2, 3] });
      } else if (system.includes('Plan functional')) {
        text = JSON.stringify({
          tests: [
            {
              title: 'About page loads',
              category: 'navigation',
              priority: 'p1',
              entryPath: '/about',
              goal: 'The about page renders',
              requiresAuth: false,
            },
          ],
        });
      } else if (generated !== undefined) {
        text = JSON.stringify({ specs: generated });
      } else {
        text = JSON.stringify({
          specs: [
            {
              slug: 'about-heading',
              title: 'About page shows a heading',
              category: 'navigation',
              priority: 'p1',
              requiresAuth: false,
              steps: [
                { action: 'goto', path: '/about' },
                { action: 'expect_visible', target: { by: 'role', role: 'heading' } },
              ],
            },
          ],
        });
      }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(frame(text) + frame('', true));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    bodies,
    authorizations,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

let root: string;
let dataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verdict-cli-llm-'));
  dataDir = mkdtempSync(join(tmpdir(), 'verdict-cli-llm-data-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { dev: 'node server.js' } }),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

function capture(): { stream: PassThrough; text: () => string } {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (chunk: Buffer) => (text += chunk.toString()));
  return { stream, text: () => text };
}

function options(overrides: Partial<RunCommandOptions>): RunCommandOptions {
  return {
    path: root,
    mode: 'quick',
    json: true,
    trustWorkspace: true,
    yes: false,
    allowNonLoopback: false,
    dataDir,
    ...overrides,
  };
}

/** Adds a custom Ollama-adapter profile at `baseUrl` to the data dir's settings. */
function addProfile(baseUrl: string, planner?: string, keyEnv?: string): string {
  const db = openDataDirDatabase(dataDir);
  try {
    const profiles = new ProviderProfileStore(new DbSettingsStore(db), new InMemorySecretStore());
    const profile = profiles.addCustom({ label: 'Mock Ollama', adapter: 'ollama', baseUrl });
    if (planner !== undefined)
      profiles.setRole('planner', { profileId: profile.id, model: planner });
    if (keyEnv !== undefined) profiles.setEnvBinding(profile.id, keyEnv);
    return profile.id;
  } finally {
    db.close();
  }
}

async function cli(
  overrides: Partial<RunCommandOptions>,
  io: Partial<RunCommandIo> = {},
): Promise<{ code: number; events: RunEvent[]; summary: RunSummary; stderr: string }> {
  const out = capture();
  const err = capture();
  const code = await runCommand(options(overrides), {
    stdout: out.stream,
    stderr: err.stream,
    env: {},
    secrets: () => Promise.resolve(new InMemorySecretStore()),
    ...(io.createStages === undefined ? { engine: { stages: stages() } } : {}),
    ...io,
  });
  const events = out
    .text()
    .trimEnd()
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => RunEventSchema.parse(JSON.parse(text)));
  const last = events.at(-1);
  if (last?.type !== 'run_finished') throw new Error(`no summary: ${err.text()}`);
  return { code, events, summary: last.summary, stderr: err.text() };
}

describe('verdict run: LLM options', () => {
  it('splits profile and model at the first colon', () => {
    expect(parseRoleFlag(`ollama:${MODEL}`)).toEqual({ profileId: 'ollama', model: MODEL });
    expect(parseRoleFlag('openai')).toEqual({ profileId: 'openai', model: null });
  });

  it('plans and generates with --planner and runs the generated spec', async () => {
    const mock = await ollamaMock();
    try {
      const id = addProfile(mock.origin);
      const { code, summary, stderr, events } = await cli({ planner: `${id}:${MODEL}` });
      expect(code).toBe(0);
      expect(stderr).toBe('');
      expect(summary.llm).toMatchObject({
        status: 'ready',
        roles: [{ role: 'planner', profileId: id, model: MODEL, locality: 'user-trusted' }],
      });
      expect(summary.tests).toMatchObject({ total: 3, passed: 3 });
      expect(
        events.some((event) => event.type === 'test_started' && event.testId === 'about-heading'),
      ).toBe(true);
      expect(mock.bodies).toHaveLength(3);
    } finally {
      await mock.close();
    }
  });

  it('uses the stored planner role without flags', async () => {
    const mock = await ollamaMock();
    try {
      addProfile(mock.origin, MODEL);
      const { summary } = await cli({});
      expect(summary.llm?.status).toBe('ready');
    } finally {
      await mock.close();
    }
  });

  it('falls back to an LLM-free run with a warning when the provider is unreachable', async () => {
    const mock = await ollamaMock();
    await mock.close();
    const id = addProfile(mock.origin);
    const { code, summary, stderr } = await cli({ planner: `${id}:${MODEL}` });
    expect(code).toBe(0);
    expect(stderr).toMatch(/^verdict: warning: .*cannot be used.*continuing without the LLM/m);
    expect(summary.llm?.status).toBe('unavailable');
    expect(summary.tests).toMatchObject({ total: 2, passed: 2 });
  });

  it('refuses a cloud profile without --allow-cloud-provider and never reads its key first', async () => {
    let keyringOpened = false;
    const { code, summary, stderr } = await cli(
      { planner: 'anthropic:claude-haiku-4-5' },
      {
        env: { ANTHROPIC_API_KEY: ENV_KEY },
        secrets: () => {
          keyringOpened = true;
          return Promise.resolve(new InMemorySecretStore());
        },
      },
    );
    expect(code).toBe(0);
    expect(keyringOpened).toBe(false);
    expect(summary.llm?.message).toContain('consent is required for https://api.anthropic.com:443');
    expect(stderr).toContain('--allow-cloud-provider https://api.anthropic.com:443');
  });

  it('asks for a missing consent in a TTY and then needs a key for the origin', async () => {
    const asked: string[] = [];
    const { summary, stderr } = await cli(
      { planner: 'anthropic:claude-haiku-4-5' },
      {
        ask: (question) => {
          asked.push(question);
          return Promise.resolve('y');
        },
      },
    );
    expect(asked).toEqual([
      'Allow sending prompts to https://api.anthropic.com:443 for this run? [y/N] ',
    ]);
    expect(stderr).toContain('Prompts sent to https://api.anthropic.com:443');
    expect(summary.llm?.message).toContain('set ANTHROPIC_API_KEY');
  });

  it('rejects bad LLM flags before the run starts', async () => {
    const db = openDataDirDatabase(dataDir);
    try {
      expect(
        await buildLlmStage(db, { planner: 'nope:model' }, { env: {}, stderr: process.stderr }),
      ).toMatchObject({
        error: expect.stringContaining('unknown provider profile "nope"') as unknown,
      });
      expect(
        await buildLlmStage(db, { planner: 'openai' }, { env: {}, stderr: process.stderr }),
      ).toMatchObject({
        error: expect.stringContaining('--planner openai:<model>') as unknown,
      });
      expect(
        await buildLlmStage(
          db,
          { planner: 'openai:gpt-5', allowCloudProvider: ['http://api.openai.com'] },
          { env: {}, stderr: process.stderr },
        ),
      ).toMatchObject({ error: expect.stringContaining('must use https') as unknown });
      expect(
        await buildLlmStage(
          db,
          { noLlm: true, planner: 'openai:gpt-5' },
          { env: {}, stderr: process.stderr },
        ),
      ).toEqual({ stage: undefined });
      expect(await buildLlmStage(db, {}, { env: {}, stderr: process.stderr })).toEqual({
        stage: undefined,
      });
    } finally {
      db.close();
    }
  });
});

describe('verdict run: consents, keys and credentials stay with this invocation', () => {
  it('ignores a consent the desktop app stored: no key is read and nothing is sent', async () => {
    const db = openDataDirDatabase(dataDir);
    try {
      new CloudConsentStore(new DbSettingsStore(db)).grant('https://api.anthropic.com');
      let keyringOpened = false;
      const reads: string[] = [];
      const env = new Proxy<Record<string, string | undefined>>(
        { ANTHROPIC_API_KEY: ENV_KEY },
        {
          get(target, property, receiver) {
            if (typeof property === 'string') reads.push(property);
            return Reflect.get(target, property, receiver) as string | undefined;
          },
        },
      );
      const built = await buildLlmStage(
        db,
        { planner: 'anthropic:claude-haiku-4-5' },
        {
          env,
          secrets: () => {
            keyringOpened = true;
            return Promise.resolve(new InMemorySecretStore());
          },
          stderr: capture().stream,
        },
      );
      if (!('stage' in built) || built.stage === undefined) throw new Error('no stage');
      expect(built.stage.missingConsents()).toEqual(['https://api.anthropic.com:443']);
      const session = await built.stage.open({
        budget: new LlmCallBudget(6),
        onSecret: () => undefined,
      });
      expect(session.status).toBe('unavailable');
      if (session.status === 'unavailable') {
        expect(session.message).toContain('consent is required for https://api.anthropic.com:443');
      }
      expect(keyringOpened).toBe(false);
      expect(reads).not.toContain('ANTHROPIC_API_KEY');
    } finally {
      db.close();
    }
  });

  it('never echoes a rejected --allow-cloud-provider value', async () => {
    const values = [
      'https://user:SECRETPW1@api.example.com',
      'https://api.example.com/?key=SECRETQ2',
      'https://api.example.com/#SECRETF3',
      'http://api.example.com/v1/SECRETP4',
      'not a url SECRETN5',
    ];
    const db = openDataDirDatabase(dataDir);
    try {
      for (const value of values) {
        const built = await buildLlmStage(
          db,
          { planner: 'openai:gpt-5', allowCloudProvider: [value] },
          { env: {}, stderr: capture().stream },
        );
        expect(built).toHaveProperty('error');
        const text = 'error' in built ? built.error : '';
        expect(text).toContain('--allow-cloud-provider');
        expect(text).not.toMatch(/SECRET/);
      }
    } finally {
      db.close();
    }
    const err = capture();
    const code = await runCommand(
      options({ allowCloudProvider: [values[1] ?? ''], planner: 'openai:gpt-5' }),
      {
        stdout: capture().stream,
        stderr: err.stream,
        env: {},
        engine: { stages: stages() },
      },
    );
    expect(code).toBe(2);
    expect(err.text()).toContain('--allow-cloud-provider');
    expect(err.text()).not.toMatch(/SECRET/);
  });

  it('keeps Verdict variables out of the managed app environment and the user ones as they are', async () => {
    const mock = await ollamaMock();
    const KEY = 'mock-provider-key-0b9c8d7e6f5a';
    try {
      const id = addProfile(mock.origin, undefined, 'MOCK_LLM_KEY');
      let launchEnv: DefaultStagesOptions['env'];
      const { summary } = await cli(
        { planner: `${id}:${MODEL}` },
        {
          env: {
            MOCK_LLM_KEY: KEY,
            OPENAI_API_KEY: 'sk-openai-not-for-the-app-1234567890',
            anthropic_api_key: 'sk-ant-not-for-the-app-1234567890',
            VERDICT_TEST_PASSWORD: 'Run-Password-4c1e9a',
            KEEP_ME: 'yes',
          },
          createStages: (stageOptions) => {
            launchEnv = stageOptions.env;
            return stages();
          },
        },
      );
      expect(summary.llm?.status).toBe('ready');
      // The provider got its key. The launched app is the user's own project: it sees the
      // user's variables as it would when run by hand, but none that Verdict reads or injects.
      expect(mock.authorizations).toContain(`Bearer ${KEY}`);
      expect(launchEnv?.['KEEP_ME']).toBe('yes');
      expect(launchEnv?.['MOCK_LLM_KEY']).toBe(KEY);
      expect(launchEnv?.['OPENAI_API_KEY']).toBe('sk-openai-not-for-the-app-1234567890');
      expect(launchEnv?.['anthropic_api_key']).toBe('sk-ant-not-for-the-app-1234567890');
      expect(launchEnv).not.toHaveProperty('VERDICT_TEST_PASSWORD');
      expect(JSON.stringify(launchEnv)).not.toContain('Run-Password-4c1e9a');
    } finally {
      await mock.close();
    }
  });

  it('strips only VERDICT_* variables, whatever their case', () => {
    const env = childEnvironment({
      PATH: '/bin',
      Groq_Api_Key: 'g',
      GEMINI_API_KEY: 'x',
      CUSTOM_GATEWAY_TOKEN: 't',
      VERDICT_TEST_USERNAME: 'u',
      verdict_test_password: 'p',
      Verdict_Anything: 'v',
      MY_VERDICT_FLAG: 'kept',
      EMPTY: undefined,
    });
    expect(env).toEqual({
      PATH: '/bin',
      Groq_Api_Key: 'g',
      GEMINI_API_KEY: 'x',
      CUSTOM_GATEWAY_TOKEN: 't',
      MY_VERDICT_FLAG: 'kept',
    });
  });

  it('reads test credentials from the environment and the login page from --login-spec', async () => {
    const file = join(root, 'login.json');
    writeFileSync(
      file,
      JSON.stringify({
        path: '/login',
        username: { by: 'label', text: 'Email' },
        password: { by: 'label', text: 'Password' },
        successUrl: '/home',
      }),
    );
    const env = { VERDICT_TEST_USERNAME: 'qa@example.test', VERDICT_TEST_PASSWORD: 'pw-123456' };
    const built = await buildAuthStage({ loginSpec: file }, env);
    if (!('stage' in built) || built.stage === undefined) throw new Error('no auth stage');
    expect(built.stage.loginSpec).toMatchObject({ path: '/login', successUrl: '/home' });
    await expect(built.stage.credentials.load()).resolves.toEqual({
      username: 'qa@example.test',
      password: 'pw-123456',
    });
    expect(built.stage.credentials.persistence).toBe('session');
    // Credentials without --login-spec: the generator's login spec is used.
    const generatedOnly = await buildAuthStage({}, env);
    expect('stage' in generatedOnly && generatedOnly.stage?.loginSpec).toBeFalsy();
    expect('stage' in generatedOnly && generatedOnly.stage !== undefined).toBe(true);
    // No credentials: no login at all.
    expect(await buildAuthStage({}, {})).toEqual({ stage: undefined });
    // A broken file is refused without its content.
    writeFileSync(file, '{"path": "https://evil.example/login", "password": "hunter2-SECRET"}');
    const broken = await buildAuthStage({ loginSpec: file }, env);
    expect(broken).toHaveProperty('error');
    expect('error' in broken ? broken.error : '').not.toContain('SECRET');
    expect(await buildAuthStage({ loginSpec: file }, {})).toHaveProperty('error');
  });

  it('skips a generated spec that needs a login when the login fails, without leaking the credentials', async () => {
    const mock = await ollamaMock([
      {
        slug: 'account-settings',
        title: 'Account settings show the profile',
        category: 'navigation',
        priority: 'p1',
        requiresAuth: true,
        steps: [
          { action: 'goto', path: '/about' },
          { action: 'expect_visible', target: { by: 'role', role: 'heading' } },
        ],
      },
    ]);
    const file = join(root, 'login.json');
    writeFileSync(
      file,
      JSON.stringify({
        path: '/login',
        username: { by: 'label', text: 'Email' },
        password: { by: 'label', text: 'Password' },
      }),
    );
    try {
      const id = addProfile(mock.origin);
      const { summary, events, stderr } = await cli(
        { planner: `${id}:${MODEL}`, loginSpec: file },
        {
          env: { VERDICT_TEST_USERNAME: 'qa@example.test', VERDICT_TEST_PASSWORD: 'pw-SECRET-77' },
        },
      );
      const finished = events.find(
        (event) => event.type === 'test_finished' && event.testId === 'account-settings',
      );
      expect(finished?.type === 'test_finished' && finished.result).toMatchObject({
        status: 'skipped',
        errorMessage: expect.stringContaining('login failed') as unknown,
      });
      expect(summary.status).toBe('completed');
      const output = JSON.stringify(events) + stderr + mock.bodies.join('');
      expect(output).not.toContain('pw-SECRET-77');
      expect(output).not.toContain('qa@example.test');
    } finally {
      await mock.close();
    }
  });
});
