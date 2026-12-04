import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Finding, Locator, Step, TestSpec } from '@verdict/shared';
import { EvidenceWriter } from '../../src/browser/evidence.js';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { SpecStore, type HealedStep, type ResultInput } from '../../src/memory/index.js';
import { RunStore } from '../../src/orchestrator/run-store.js';
import { createRedactor } from '../../src/security/redactor.js';

// A seeded history: two runs of one project with a fix (cart-works), a regression (home-loads)
// with an LLM finding carrying a patch, mapped stack and file evidence, a flaky result with its
// runner finding, and a kept spec healed in the second run (pending approval). A third run belongs
// to another project. Some stored text carries secrets that escaped the first redaction pass, so
// tests can check that every response is redacted again.

export const T0 = 1_800_000_000_000;
/** A provider-token-shaped secret (pattern redaction). */
export const PATTERN_SECRET = 'sk-proj-Seeded-Key-6f1d0c9a7b3e5521';
/** A value only the dynamic set knows (passed as an extra secret). */
export const DYNAMIC_SECRET = 'Seeded-Dyn-Secret-77aa19';
export const PROJECT_PATH = '/work/shop-secret-folder';
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

export const loginButton: Locator = { by: 'role', role: 'button', name: 'Sign in' };
export const healedLocator: Locator = { by: 'testid', id: 'login-submit' };
export const healedClick: HealedStep = {
  stepIndex: 2,
  oldLocator: loginButton,
  newLocator: healedLocator,
  matched: ['testId'],
};

export function makeSpec(slug: string, steps?: Step[]): TestSpec {
  return {
    slug,
    title: `Spec ${slug}`,
    category: 'form',
    priority: 'p1',
    requiresAuth: false,
    origin: 'llm',
    steps: steps ?? [
      { action: 'goto', path: '/login' },
      { action: 'fill', target: { by: 'label', text: 'Email' }, value: 'a@example.test' },
      { action: 'click', target: loginButton },
      { action: 'expect_url', pattern: '/dashboard' },
    ],
  };
}

export function result(status: ResultInput['status'], extra: Partial<ResultInput> = {}) {
  return {
    status,
    durationMs: 120,
    failedStepIndex: status === 'failed' ? 1 : null,
    errorMessage: status === 'failed' ? 'locator matched nothing' : null,
    actionHistory: [
      {
        t: T0,
        phase: 'before',
        stepIndex: 0,
        action: 'goto',
        target: '/',
        ok: null,
        durationMs: null,
      },
      {
        t: T0 + 5,
        phase: 'after',
        stepIndex: 0,
        action: 'goto',
        target: '/',
        ok: true,
        durationMs: 5,
      },
    ],
    ...extra,
  } satisfies ResultInput;
}

export interface Seeded {
  readonly db: DatabaseService;
  readonly dataDir: string;
  readonly runStore: RunStore;
  readonly store: SpecStore;
  readonly projectId: string;
  readonly otherProjectId: string;
  readonly run1: string;
  readonly run2: string;
  readonly otherRun: string;
  readonly results: {
    readonly login1: string;
    readonly cart1: string;
    readonly login2: string;
    readonly cart2: string;
    readonly home2: string;
    readonly search2: string;
  };
  readonly revisions: { readonly login1: string };
  readonly specs: { readonly login: string };
  readonly findings: { readonly llm: string; readonly runner: string };
  readonly evidence: {
    readonly screenshot: string;
    readonly console: string;
    readonly aria: string;
    readonly stack: string;
    readonly pageScreenshot: string;
  };
  readonly files: { readonly screenshot: string; readonly console: string };
  close(): void;
}

export async function seedHistory(): Promise<Seeded> {
  const dataDir = mkdtempSync(join(tmpdir(), 'verdict-history-'));
  const db = createDatabase({ filePath: ':memory:' });
  const runStore = new RunStore(db);
  let clock = T0;
  const store = new SpecStore(db, { now: () => clock });
  const projectId = runStore.ensureProject(PROJECT_PATH, 'shop', T0).id;
  const otherProjectId = runStore.ensureProject('/work/other', 'other', T0).id;
  const newRun = (id: string, project: string, startedAt: number): string => {
    runStore.createRun({
      id,
      projectId: project,
      target: {
        kind: 'managed',
        projectPath: project === projectId ? PROJECT_PATH : '/work/other',
      },
      mode: 'quick',
      startedAt,
    });
    return id;
  };
  const finish = (runId: string, overall: number): void => {
    runStore.finishRun(runId, {
      status: 'completed',
      phase: 'done',
      finishedAt: clock + 30_000,
      partial: false,
      score: {
        overall,
        functional: overall,
        stability: 1,
        a11y: null,
        security: null,
        notes: [],
      },
      metrics: { totalMs: 30_000 },
    });
  };
  const homeSteps: Step[] = [
    { action: 'goto', path: '/' },
    { action: 'expect_visible', target: { by: 'role', role: 'heading', name: 'Home' } },
  ];

  // Run 1: login, home and search pass; cart fails.
  const run1 = newRun('run-1', projectId, T0 + 60_000);
  clock += 1000;
  const login1Rev = runStore.recordSpec(projectId, makeSpec('login-works'), run1, clock);
  const cart1Rev = runStore.recordSpec(projectId, makeSpec('cart-works'), run1, clock);
  const home1Rev = runStore.recordSpec(projectId, makeSpec('home-loads', homeSteps), run1, clock);
  const search1Rev = runStore.recordSpec(projectId, makeSpec('search-works'), run1, clock);
  const login1 = store.recordResult(run1, login1Rev, result('passed')).resultId;
  const cart1 = store.recordResult(run1, cart1Rev, result('failed')).resultId;
  store.recordResult(run1, home1Rev, result('passed'));
  store.recordResult(run1, search1Rev, result('passed'));
  finish(run1, 0.75);

  // Run 2: login passes with a heal (kept spec: pending), cart is fixed, home regresses, search
  // is flaky.
  const run2 = newRun('run-2', projectId, T0 + 120_000);
  clock += 60_000;
  const login2Rev = runStore.recordSpec(projectId, makeSpec('login-works'), run2, clock);
  const cart2Rev = runStore.recordSpec(projectId, makeSpec('cart-works'), run2, clock);
  const home2Rev = runStore.recordSpec(projectId, makeSpec('home-loads', homeSteps), run2, clock);
  const search2Rev = runStore.recordSpec(projectId, makeSpec('search-works'), run2, clock);
  const login2 = store.recordResult(
    run2,
    login2Rev,
    result('passed', { healedSteps: [healedClick] }),
  ).resultId;
  const cart2 = store.recordResult(run2, cart2Rev, result('passed')).resultId;
  const home2 = store.recordResult(
    run2,
    home2Rev,
    result('failed', {
      errorMessage: `GET /api/home returned 500 (token ${PATTERN_SECRET}, ${DYNAMIC_SECRET})`,
    }),
  ).resultId;
  const search2 = store.recordResult(run2, search2Rev, result('flaky', { attempts: 2 })).resultId;

  // Evidence of the failing result, written through the evidence writer like the runner does.
  const writer = (await EvidenceWriter.open(dataDir)).scope('runs', run2);
  const screenshotPath = await writer.write(['home-loads', 'screenshot.jpg'], JPEG);
  const consolePath = await writer.writeRedactedJson(
    ['home-loads', 'console.json'],
    { lines: ['TypeError: boom'] },
    createRedactor({}),
  );
  // A secret that escaped the first pass, appended to the stored file.
  appendFileSync(consolePath, `// leaked ${PATTERN_SECRET} and ${DYNAMIC_SECRET}\n`);
  const ariaPath = await writer.write(['home-loads', 'aria.yaml'], '- heading "Home"\n');
  const [screenshot, consoleId, aria, stack] = runStore.insertEvidence(run2, 'result', home2, [
    { kind: 'screenshot', pathOrJson: screenshotPath },
    { kind: 'console', pathOrJson: consolePath },
    { kind: 'aria_snapshot', pathOrJson: ariaPath },
    {
      kind: 'stack',
      pathOrJson: JSON.stringify({
        file: 'src/server/routes.ts',
        line: 12,
        column: 5,
        source: 'server',
        evidenceId: 'stderr#1',
      }),
    },
  ]);
  if (
    screenshot === undefined ||
    consoleId === undefined ||
    aria === undefined ||
    stack === undefined
  ) {
    throw new Error('evidence not stored');
  }

  const pageShot = await writer.write(['pages', 'home.jpg'], JPEG);
  const pageId = runStore.insertPage(run2, {
    url: 'http://localhost:3000/',
    documentStatus: 200,
    pageErrors: 0,
    consoleErrors: 0,
    httpErrorResponses: 1,
    transportFailures: 0,
    axeStatus: 'ok',
    axeViolations: [{ ruleId: 'color-contrast', impact: 'serious', nodes: 2 }],
    lcpMs: 800,
    cls: 0.01,
    ttfbMs: 40,
    screenshotPath: pageShot,
  });
  const [pageScreenshot] = runStore.insertEvidence(run2, 'page', pageId, [
    { kind: 'screenshot', pathOrJson: pageShot },
  ]);
  if (pageScreenshot === undefined) throw new Error('evidence not stored');

  const llm: Finding = {
    id: 'finding-llm',
    runId: run2,
    resultId: home2,
    pageId: null,
    source: 'llm',
    severity: 'high',
    confidence: 0.7,
    category: 'backend',
    title: 'Home API throws on an empty cart',
    observations: [
      { text: `The API answered 500 with ${PATTERN_SECRET}`, evidenceIds: [consoleId] },
    ],
    hypothesis: 'The handler reads items of an undefined cart.',
    recommendation: 'Default the cart to an empty list.',
    reproductionSteps: ['Open /', 'See the 500'],
    patchDiff:
      '--- a/src/server/routes.ts\n+++ b/src/server/routes.ts\n@@ -12,1 +12,1 @@\n-  cart.items\n+  (cart ?? { items: [] }).items\n',
    patchStatus: 'applies',
    files: ['src/server/routes.ts', 'C:/Users/someone/elsewhere.ts'],
    // The analysis document as failure analysis stores it: the critic report is its `critic`.
    critic: {
      analysis: 'llm',
      critic: {
        version: 1,
        files: {
          kept: ['src/server/routes.ts'],
          dropped: [{ path: '/etc/passwd', reason: 'outside_workspace' }],
        },
        observations: { kept: 1, dropped: [], removedIds: [] },
        patch: {
          status: 'applies',
          files: [
            {
              oldPath: 'a/src/server/routes.ts',
              newPath: 'b/src/server/routes.ts',
              file: 'src/server/routes.ts',
              status: 'applies',
              hunks: 1,
            },
          ],
        },
        confidence: { original: 0.8, final: 0.7, adjustments: ['files: one dropped'] },
      },
      location: 'src/server/routes.ts:12:5',
      locations: [
        {
          file: 'src/server/routes.ts',
          line: 12,
          column: 5,
          source: 'server',
          via: 'server-stack',
          confidence: 0.9,
          evidenceId: 'stack#1',
        },
      ],
      serverErrors: [],
      results: [home2],
      evidenceMap: { 'console#1': consoleId, 'stack#1': stack },
    },
    groupKey: 'group-home',
    ruleId: null,
    target: null,
  };
  const runner: Finding = {
    id: 'finding-runner',
    runId: run2,
    resultId: search2,
    pageId: null,
    source: 'runner',
    severity: 'low',
    confidence: 1,
    category: 'flaky',
    title: 'Flaky test: search-works',
    observations: [],
    hypothesis: 'The test failed once and passed on the retry.',
    recommendation: 'Look for a race in the search page.',
    reproductionSteps: [],
    patchDiff: null,
    patchStatus: 'none',
    files: [],
    critic: {},
    groupKey: 'flaky-search',
    ruleId: null,
    target: null,
  };
  runStore.insertFinding(llm);
  runStore.insertFinding(runner);
  finish(run2, 0.6);

  const otherRun = newRun('run-other', otherProjectId, T0 + 90_000);
  finish(otherRun, 1);

  return {
    db,
    dataDir,
    runStore,
    store,
    projectId,
    otherProjectId,
    run1,
    run2,
    otherRun,
    results: { login1, cart1, login2, cart2, home2, search2 },
    revisions: { login1: login1Rev },
    specs: { login: revisionSpec(db, login1Rev) },
    findings: { llm: llm.id, runner: runner.id },
    evidence: { screenshot, console: consoleId, aria, stack, pageScreenshot },
    files: { screenshot: screenshotPath, console: consolePath },
    close() {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function revisionSpec(db: DatabaseService, revisionId: string): string {
  const row = db.sqlite
    .prepare('select spec_id from spec_revisions where id = ?')
    .get(revisionId) as { spec_id: string } | undefined;
  if (row === undefined) throw new Error('unknown revision');
  return row.spec_id;
}
