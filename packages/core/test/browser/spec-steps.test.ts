import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TestSpecSchema, type StepInput, type TestSpec } from '@verdict/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createBrowserPool,
  EvidenceWriter,
  FILL_REDACTION_MARKER,
  runSpec,
  type BrowserPool,
  type RunSpecOptions,
  type SpecResult,
} from '../../src/browser/index.js';
import { OriginSet } from '../../src/network/index.js';
import { createRedactor } from '../../src/security/index.js';
import type { TestServer } from './servers.js';
import {
  ACCESS_KEY,
  SESSION_COOKIE,
  SESSION_VALUE,
  startStepApp,
  USER_EMAIL,
  USER_PASSWORD,
  WRONG_PASSWORD,
} from './step-fixtures.js';

// Launches Chromium; CI runners need more than the 5 s default.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// The interaction steps of the SpecRunner (SPEC §5, §5.2) against local pages in headless
// Chromium: every step type passing and failing, the locator kinds, timeouts, secret fill
// values and authentication.

const redactor = createRedactor({});
const poolController = new AbortController();
let app: TestServer;
let pool: BrowserPool;
let dir: string;
let evidence: EvidenceWriter;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'verdict-steps-'));
  evidence = (await EvidenceWriter.open(dir)).scope('runs', 'steps-run');
  app = await startStepApp();
  pool = await createBrowserPool({ workers: 2, headless: true, signal: poolController.signal });
}, 60_000);

afterAll(async () => {
  poolController.abort();
  await pool.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

function options(overrides: Partial<RunSpecOptions> = {}): RunSpecOptions {
  return {
    baseUrl: app.origin,
    originSet: new OriginSet([app.origin]),
    evidence,
    redactor,
    signal: new AbortController().signal,
    actionTimeoutMs: 1500,
    testTimeoutMs: 20_000,
    ...overrides,
  };
}

let counter = 0;
function spec(steps: StepInput[], requiresAuth = false): TestSpec {
  counter += 1;
  return TestSpecSchema.parse({
    slug: `steps-${String(counter)}`,
    title: 'steps',
    category: 'form',
    priority: 'p1',
    requiresAuth,
    origin: 'llm',
    steps,
  });
}

function run(steps: StepInput[], overrides: Partial<RunSpecOptions> = {}): Promise<SpecResult> {
  return runSpec(pool, spec(steps), options(overrides));
}

/** The result and every text evidence file. */
async function texts(result: SpecResult): Promise<string[]> {
  const all = [JSON.stringify(result)];
  for (const { path, kind } of result.evidence) {
    if (kind !== 'screenshot') all.push(await readFile(path, 'utf8'));
  }
  return all;
}

const loginSteps = (password: string): StepInput[] => [
  { action: 'goto', path: '/form' },
  { action: 'fill', target: { by: 'label', text: 'Email' }, value: USER_EMAIL },
  { action: 'fill', target: { by: 'label', text: 'Password' }, value: password },
  { action: 'click', target: { by: 'role', role: 'button', name: 'Sign in' } },
  { action: 'wait_for_url', pattern: '/dashboard' },
  { action: 'expect_text', target: { by: 'testid', id: 'greeting' }, text: 'Welcome back, Ada' },
  { action: 'expect_url', pattern: '/dashboard' },
];

describe('runSpec: login flow', () => {
  it('signs in through a form that posts and redirects', async () => {
    const result = await run(loginSteps(USER_PASSWORD));
    expect(result.errorMessage).toBeNull();
    expect(result.status).toBe('passed');
    expect(result.actionHistory).toHaveLength(14);
    expect(result.actionHistory.every((e) => e.phase === 'before' || e.ok === true)).toBe(true);
    const targets = result.actionHistory.map((e) => e.target);
    expect(targets).toContain(`label "Email" = "${USER_EMAIL}"`);
    expect(targets).toContain(`label "Password" = ${FILL_REDACTION_MARKER}`);
    expect(targets).toContain('role=button "Sign in"');
    expect(result.finalUrl).toBe(`${app.origin}/dashboard`);
    // The policy stopped the POST's redirect; the runner followed it with a checked navigation.
    expect(result.blocked.map((entry) => entry.reason)).toContain('redirect_not_replayable');
    expect(JSON.stringify(result)).not.toContain(USER_PASSWORD);
  }, 30_000);

  it('never writes a rejected password to the history, the result or the evidence', async () => {
    const result = await run(loginSteps(WRONG_PASSWORD));
    expect(result.status).toBe('failed');
    expect(result.failedStepIndex).toBe(4);
    expect(result.errorMessage).toContain('URL did not match /dashboard');
    expect(result.evidence.map((e) => e.kind)).toContain('aria_snapshot');
    const all = await texts(result);
    for (const text of all) expect(text).not.toContain(WRONG_PASSWORD);
    const aria = await readFile(
      result.evidence.find((e) => e.kind === 'aria_snapshot')?.path ?? '',
      'utf8',
    );
    expect(aria).toContain(`Rejected password ${FILL_REDACTION_MARKER}`);
    expect(result.consoleErrors[0]?.text).toContain(FILL_REDACTION_MARKER);
  }, 30_000);

  it('masks a credential typed into a text field recognised by its name', async () => {
    const result = await run([
      { action: 'goto', path: '/access' },
      { action: 'fill', target: { by: 'label', text: 'Access' }, value: ACCESS_KEY },
      { action: 'click', target: { by: 'role', role: 'button', name: 'Check' } },
      { action: 'expect_no_console_errors' },
    ]);
    expect(result.status).toBe('failed');
    expect(result.failedStepIndex).toBe(3);
    expect(result.actionHistory[2]?.target).toBe(`label "Access" = ${FILL_REDACTION_MARKER}`);
    for (const text of await texts(result)) expect(text).not.toContain(ACCESS_KEY);
  }, 30_000);

  it('masks a secret that a GET form puts into the URL', async () => {
    const pin = 'pin 4821/x';
    const result = await run([
      { action: 'goto', path: '/get-form' },
      { action: 'fill', target: { by: 'label', text: 'User' }, value: 'ada' },
      { action: 'fill', target: { by: 'label', text: 'PIN' }, value: pin },
      { action: 'press', key: 'Enter' },
      { action: 'wait_for_url', pattern: '/found' },
      { action: 'expect_visible', target: { by: 'text', text: 'Nothing like this' } },
    ]);
    expect(result.status).toBe('failed');
    expect(result.failedStepIndex).toBe(5);
    expect(result.finalUrl).toContain('/found?user=ada&pin=');
    for (const text of await texts(result)) {
      expect(text).not.toContain(pin);
      expect(text).not.toContain(encodeURIComponent(pin).replaceAll('%20', '+'));
    }
  }, 30_000);
});

describe('runSpec: step types', () => {
  const passing: [string, StepInput[]][] = [
    ['goto', [{ action: 'goto', path: '/widgets' }]],
    [
      'click',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'click', target: { by: 'role', role: 'link', name: 'Go to the app' } },
        { action: 'wait_for_url', pattern: '/spa' },
      ],
    ],
    [
      'fill',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'fill', target: { by: 'placeholder', text: 'Search products' }, value: 'lamp' },
      ],
    ],
    [
      'select',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'select', target: { by: 'label', text: 'Size' }, value: 'Large' },
        { action: 'expect_text', target: { by: 'testid', id: 'size-out' }, text: 'Picked l' },
      ],
    ],
    [
      'press',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'fill', target: { by: 'label', text: 'Search' }, value: 'lamp' },
        { action: 'press', key: 'Enter' },
        { action: 'expect_text', target: { by: 'testid', id: 'key-out' }, text: 'Searched lamp' },
        { action: 'press', key: 'Escape' },
        { action: 'expect_text', target: { by: 'testid', id: 'key-out' }, text: 'Escaped' },
        { action: 'press', key: 'Tab' },
      ],
    ],
    [
      'wait_for_url and expect_url',
      [
        { action: 'goto', path: '/spa' },
        { action: 'click', target: { by: 'role', role: 'button', name: 'Next step' } },
        { action: 'wait_for_url', pattern: '/spa/*?tab=b' },
        { action: 'expect_url', pattern: '/spa/**' },
        { action: 'expect_text', target: { by: 'testid', id: 'step' }, text: 'Step 2' },
      ],
    ],
    [
      'expect_visible',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'click', target: { by: 'role', role: 'button', name: 'Reveal' } },
        { action: 'expect_visible', target: { by: 'text', text: 'Revealed text' } },
      ],
    ],
    [
      'expect_response',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'expect_response', urlPattern: '/widgets', status: 200 },
        { action: 'expect_document_status' },
        { action: 'expect_no_page_errors' },
        { action: 'expect_no_console_errors' },
        { action: 'expect_no_server_errors' },
      ],
    ],
  ];

  it.each(passing)(
    'passes %s',
    async (_name, steps) => {
      const result = await run(steps);
      expect(result.errorMessage).toBeNull();
      expect(result.status).toBe('passed');
      expect(result.actionHistory).toHaveLength(steps.length * 2);
    },
    30_000,
  );

  const failing: [string, StepInput[], string][] = [
    [
      'goto',
      [{ action: 'goto', path: '/nowhere' }, { action: 'expect_document_status' }],
      'Document status 404',
    ],
    [
      'click',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'click', target: { by: 'role', role: 'button', name: 'Delete everything' } },
      ],
      'No visible element matches role=button "Delete everything" within 1500 ms',
    ],
    [
      'fill',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'fill', target: { by: 'label', text: 'Size' }, value: 'x' },
      ],
      'fill label "Size" failed',
    ],
    [
      'select',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'select', target: { by: 'label', text: 'Size' }, value: 'Huge' },
      ],
      'select label "Size" failed',
    ],
    [
      'press',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'fill', target: { by: 'label', text: 'Search' }, value: 'lamp' },
        { action: 'press', key: 'Tab' },
        { action: 'expect_text', target: { by: 'testid', id: 'key-out' }, text: 'Searched lamp' },
      ],
      'testid "key-out" does not contain "Searched lamp"; found "Left the field"',
    ],
    [
      'wait_for_url',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'wait_for_url', pattern: '/checkout' },
      ],
      'URL did not match /checkout within 1500 ms; the page is at /widgets',
    ],
    [
      'expect_url',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'expect_url', pattern: '/widgets?tab=a' },
      ],
      'Expected a URL matching /widgets?tab=a; the page is at /widgets',
    ],
    [
      'expect_visible',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'expect_visible', target: { by: 'role', role: 'button', name: 'Hidden action' } },
      ],
      'No visible element matches role=button "Hidden action"',
    ],
    [
      'expect_text',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'expect_text', target: { by: 'testid', id: 'size-out' }, text: 'Picked s' },
      ],
      'testid "size-out" does not contain "Picked s"; found "Nothing picked"',
    ],
    [
      'expect_response',
      [
        { action: 'goto', path: '/widgets' },
        { action: 'expect_response', urlPattern: '/api/*', status: 200 },
      ],
      'No 200 response matching /api/*',
    ],
  ];

  it.each(failing)(
    'fails %s with a clear message',
    async (_name, steps, message) => {
      const result = await run(steps);
      expect(result.status).toBe('failed');
      expect(result.failedStepIndex).toBe(steps.length - 1);
      expect(result.errorMessage).toContain(message);
      expect(result.actionHistory.at(-1)?.ok).toBe(false);
      expect(result.evidence.map((e) => e.kind)).toContain('console');
    },
    30_000,
  );
});

describe('runSpec: locators', () => {
  it('resolves every locator kind', async () => {
    const result = await run([
      { action: 'goto', path: '/widgets' },
      { action: 'expect_visible', target: { by: 'role', role: 'heading', name: 'Widgets' } },
      { action: 'expect_visible', target: { by: 'role', role: 'combobox' } },
      { action: 'expect_visible', target: { by: 'label', text: 'Size' } },
      { action: 'expect_visible', target: { by: 'placeholder', text: 'Search products' } },
      { action: 'expect_visible', target: { by: 'text', text: 'Nothing picked' } },
      { action: 'expect_visible', target: { by: 'testid', id: 'key-out' } },
      // An assertion is satisfied by any visible match.
      { action: 'expect_visible', target: { by: 'text', text: 'Duplicate' } },
      // A role's name is exact: "Save" does not also match "Save draft".
      { action: 'click', target: { by: 'role', role: 'button', name: 'Save' } },
      // An ambiguous text locator is narrowed to its exact match.
      { action: 'click', target: { by: 'text', text: 'Save' } },
    ]);
    expect(result.errorMessage).toBeNull();
    expect(result.status).toBe('passed');
  }, 30_000);

  it('fails an action on an ambiguous locator', async () => {
    const result = await run([
      { action: 'goto', path: '/widgets' },
      { action: 'click', target: { by: 'text', text: 'Duplicate' } },
    ]);
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toBe('text "Duplicate" matches 2 visible elements');
  }, 30_000);
});

describe('runSpec: timeouts', () => {
  it('fails a missing locator after actionTimeoutMs, not testTimeoutMs', async () => {
    const started = Date.now();
    const result = await run(
      [
        { action: 'goto', path: '/widgets' },
        { action: 'expect_visible', target: { by: 'testid', id: 'never-there' } },
      ],
      { actionTimeoutMs: 500, testTimeoutMs: 20_000 },
    );
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toBe(
      'No visible element matches testid "never-there" within 500 ms',
    );
    expect(Date.now() - started).toBeLessThan(8000);
  }, 30_000);

  it('times out the test at testTimeoutMs while a step is waiting', async () => {
    const result = await run(
      [
        { action: 'goto', path: '/widgets' },
        { action: 'expect_visible', target: { by: 'testid', id: 'never-there' } },
      ],
      { actionTimeoutMs: 10_000, testTimeoutMs: 2000 },
    );
    expect(result.status).toBe('timeout');
    expect(result.failedStepIndex).toBe(1);
    expect(result.errorMessage).toBe('Test exceeded 2000 ms');
  }, 30_000);
});

describe('runSpec: authentication', () => {
  const authSteps: StepInput[] = [
    { action: 'goto', path: '/dashboard' },
    { action: 'expect_text', target: { by: 'testid', id: 'greeting' }, text: 'Welcome back' },
  ];

  it('skips a spec that requires authentication when no state is given', async () => {
    const before = app.paths.length;
    const result = await runSpec(pool, spec(authSteps, true), options());
    expect(result.status).toBe('skipped');
    expect(result.skipReason).toBe('auth_unavailable');
    expect(result.cancelled).toBe(false);
    expect(app.paths.length).toBe(before);
  });

  it('runs a spec that requires authentication with the given state', async () => {
    const statePath = join(dir, 'state.json');
    const { hostname } = new URL(app.origin);
    await writeFile(
      statePath,
      JSON.stringify({
        cookies: [
          {
            name: SESSION_COOKIE,
            value: SESSION_VALUE,
            domain: hostname,
            path: '/',
            expires: -1,
            httpOnly: true,
            secure: false,
            sameSite: 'Lax',
          },
        ],
        origins: [],
      }),
    );
    const result = await runSpec(pool, spec(authSteps, true), options({ storageState: statePath }));
    expect(result.errorMessage).toBeNull();
    expect(result.status).toBe('passed');
  }, 30_000);

  it('skips a spec with an api_get step', async () => {
    const result = await run([{ action: 'api_get', path: '/api/ping', expectStatus: 200 }]);
    expect(result.status).toBe('skipped');
    expect(result.skipReason).toBe('unsupported_step');
  });
});
