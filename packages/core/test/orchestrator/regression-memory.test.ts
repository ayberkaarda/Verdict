// Phase 3 wiring of the regression memory into runs (SPEC §3.4, §6, §9.1, §9.2): kept specs run
// first and count toward the one test cap, results go through SpecStore with their fingerprints,
// heals are routed (pending for kept specs, a revision for a generated spec of the same run), a
// flaky retry's runner finding is persisted and round-trips through JSON, and the History diff of
// two runs shows a seeded fix and a seeded regression.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  FindingSchema,
  type ElementFingerprint,
  type Locator,
  type RunEvent,
  type RunSummary,
  type TestSpec,
} from '@verdict/shared';
import { smokeSlug, type BrowserPool, type SpecResult } from '../../src/browser/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import { findingMapper } from '../../src/db/mappers/index.js';
import { evidence, findings, testResults, testSpecs } from '../../src/db/schema.js';
import { SpecStore } from '../../src/memory/index.js';
import {
  RunOrchestrator,
  type BrowserStage,
  type LlmStage,
  type RunStages,
} from '../../src/orchestrator/index.js';
import type {
  RetriedSpecResult,
  StageRunSpecOptions,
} from '../../src/orchestrator/browser-stage.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { startMockServer, type MockServer } from '../ai/providers/mock-server.js';
import {
  fakeBrowser,
  fakePage,
  fakeResult,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
  type FakeBrowserOptions,
} from './fakes.js';
import { localOllama, MODEL, routeOllama, SPECS, testLlmStage } from './llm-fakes.js';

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

const site = [
  fakePage('http://localhost:3000/'),
  fakePage('http://localhost:3000/about', { index: 1, depth: 1 }),
  fakePage('http://localhost:3000/contact', { index: 2, depth: 1 }),
];
const HOME = smokeSlug('/');
const ABOUT = smokeSlug('/about');
const CONTACT = smokeSlug('/contact');

const FINGERPRINT: ElementFingerprint = {
  role: 'heading',
  name: 'Home page shows its heading',
  testId: 'home-title',
  label: null,
  placeholder: null,
  inputType: null,
  inputName: null,
  nearbyText: null,
  tag: 'h1',
};

function plannerOnly(): LlmStage {
  const profile = localOllama(server.origin);
  return testLlmStage({
    profiles: [profile],
    roles: { planner: { profileId: profile.id, model: MODEL }, analyzer: null },
  });
}

/** What a retried run of `spec` should return instead of the plain fake result. */
type Retry = (
  spec: TestSpec,
  first: SpecResult,
  options: StageRunSpecOptions,
) => Partial<RetriedSpecResult> | undefined;

interface RunInput {
  readonly browser?: Partial<FakeBrowserOptions>;
  readonly retry?: Retry;
  readonly llm?: LlmStage;
  readonly workers?: number;
}

interface RunOutput {
  readonly summary: RunSummary;
  readonly events: RunEvent[];
  readonly runId: string;
  readonly specsRun: string[];
  readonly options: Map<string, StageRunSpecOptions>;
}

async function run(input: RunInput = {}): Promise<RunOutput> {
  const browser = fakeBrowser({ pages: site, ...input.browser });
  const options = new Map<string, StageRunSpecOptions>();
  const stage: BrowserStage = {
    ...browser.stage,
    async runSpecWithRetry(pool: BrowserPool, spec: TestSpec, runOptions: StageRunSpecOptions) {
      options.set(spec.slug, runOptions);
      const first = await browser.stage.runSpec(pool, spec, runOptions);
      const extra = input.retry?.(spec, first, runOptions);
      return { ...first, attempts: 1, attemptResults: [first], runnerFinding: null, ...extra };
    },
  };
  const base = fakeStages(stage).stages;
  const stages: RunStages = { ...base, ...(input.llm === undefined ? {} : { llm: input.llm }) };
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages,
    workers: input.workers ?? 2,
  });
  const events: RunEvent[] = [];
  const handle = await orchestrator.start(
    { target: { kind: 'managed', projectPath: project.root } },
    (event) => events.push(event),
  );
  const summary = await handle.done;
  return { summary, events, runId: handle.runId, specsRun: browser.state.specsRun, options };
}

function finished(events: readonly RunEvent[], slug: string) {
  const event = events.find(
    (candidate) => candidate.type === 'test_finished' && candidate.testId === slug,
  );
  if (event?.type !== 'test_finished') throw new Error(`no result for ${slug}`);
  return event.result;
}

function specId(slug: string): string {
  const row = db.db
    .select({ id: testSpecs.id })
    .from(testSpecs)
    .where(eq(testSpecs.slug, slug))
    .get();
  if (row === undefined) throw new Error(`no spec ${slug}`);
  return row.id;
}

describe('regression memory in runs', () => {
  it('runs kept specs first, counts them in the test cap and records them by revision', async () => {
    const first = await run();
    expect(first.summary.tests).toMatchObject({ total: 3, passed: 3 });
    expect(first.summary.regression).toMatchObject({ kept: 0 });
    const store = new SpecStore(db);
    const projectId = store.spec(specId(HOME)).projectId;
    expect(
      store
        .keptSpecsFor(projectId)
        .map((kept) => kept.slug)
        .sort(),
    ).toEqual([HOME, ABOUT, CONTACT].sort());

    // A new page appears; the kept specs run before anything the new crawl produces.
    const keptBefore = store.keptSpecsFor(projectId);
    const pages = [...site, fakePage('http://localhost:3000/news', { index: 3, depth: 1 })];
    const second = await run({ browser: { pages, pageDelayMs: 30 }, workers: 1 });
    expect(second.specsRun.slice(0, 3)).toEqual(keptBefore.map((kept) => kept.slug));
    expect(second.specsRun.at(-1)).toBe(smokeSlug('/news'));
    // Rediscovered pages do not run their smoke spec twice.
    expect(second.specsRun).toHaveLength(4);
    expect(second.summary.regression).toMatchObject({ kept: 3 });
    expect(second.summary.tests).toMatchObject({ total: 4, passed: 4 });

    // Every result of the second run references the revision the spec was kept with.
    const revisions = new Set(keptBefore.map((kept) => kept.revisionId));
    const rows = db.db
      .select()
      .from(testResults)
      .where(eq(testResults.runId, second.runId))
      .all()
      .filter((row) => revisions.has(row.specRevisionId));
    expect(rows).toHaveLength(3);
  });

  it('persists a flaky result with its runner finding, which round-trips through JSON', async () => {
    const shot = 'runs/x/about/screenshot.jpg';
    const consoleFile = 'runs/x/about/console.json';
    const { summary, events, runId } = await run({
      retry: (spec, first) =>
        spec.slug === ABOUT
          ? {
              status: 'flaky',
              attempts: 2,
              evidence: [
                { kind: 'screenshot', path: shot },
                { kind: 'console', path: consoleFile },
              ],
              runnerFinding: {
                source: 'runner',
                category: 'flaky',
                severity: 'low',
                confidence: 1,
                title: 'Flaky test: About',
                observations: [
                  {
                    text: 'Attempt 1 failed. Attempt 2 passed in a fresh browser context.',
                    evidencePaths: [shot, consoleFile],
                  },
                ],
                hypothesis: 'Timing.',
                recommendation: 'Look for races.',
                reproductionSteps: ['Run it twice.'],
                patchDiff: null,
                patchStatus: 'none',
                files: [],
                critic: null,
                groupKey: `flaky:${spec.slug}`,
                ruleId: null,
                target: null,
              },
              attemptResults: [first, first],
            }
          : undefined,
    });
    expect(summary.tests).toMatchObject({ flaky: 1, passed: 2 });
    expect(summary.regression).toMatchObject({ flaky: 1 });
    expect(finished(events, ABOUT)).toMatchObject({ status: 'flaky', attempts: 2 });

    const result = db.db
      .select()
      .from(testResults)
      .where(and(eq(testResults.runId, runId), eq(testResults.status, 'flaky')))
      .get();
    expect(result).toMatchObject({ attempts: 2 });
    const rows = db.db.select().from(findings).where(eq(findings.runId, runId)).all();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (row === undefined) throw new Error('no finding row');
    const stored = findingMapper.fromRow(row);
    expect(stored).toMatchObject({ source: 'runner', category: 'flaky', resultId: result?.id });
    // Evidence paths became the ids of the evidence rows stored for the result.
    const evidenceRows = db.db
      .select()
      .from(evidence)
      .where(eq(evidence.ownerId, result?.id ?? ''))
      .all();
    const byPath = new Map(evidenceRows.map((row) => [row.pathOrJson, row.id]));
    expect(stored.observations[0]?.evidenceIds).toEqual([
      byPath.get(shot),
      byPath.get(consoleFile),
    ]);
    // The export is the domain value as JSON: it parses back to the same finding.
    const exported = JSON.parse(JSON.stringify(stored)) as unknown;
    expect(FindingSchema.parse(exported)).toEqual(stored);
    const event = events.find((candidate) => candidate.type === 'finding');
    expect(event?.type === 'finding' ? event.finding : null).toEqual(stored);
    expect(summary.findings).toEqual([
      expect.objectContaining({ id: stored.id, source: 'runner', location: 'unknown' }),
    ]);
  });

  it('routes a heal of a kept spec to approval and of a same-run generated spec to a revision', async () => {
    const renamed: Locator = { by: 'testid', id: 'home-title' };
    const heal = (spec: TestSpec) => {
      const target = spec.steps[1];
      if (target === undefined || !('target' in target)) throw new Error('no locator step');
      return {
        stepIndex: 1,
        oldLocator: target.target,
        newLocator: renamed,
        matched: ['testId' as const],
      };
    };
    routeOllama(server, {});
    const first = await run({
      llm: plannerOnly(),
      retry: (spec, result) => {
        if (spec.slug === 'about-team') return { healed: true, heals: [heal(spec)] };
        if (spec.slug === 'home-heading' && result.status === 'passed') {
          return { fingerprints: [{ stepIndex: 1, fingerprint: FINGERPRINT }] };
        }
        return undefined;
      },
    });
    expect(finished(first.events, 'about-team')).toMatchObject({
      status: 'passed',
      heal: 'revision',
      note: 'passed with heal (new revision)',
    });
    const store = new SpecStore(db);
    const about = store.revisions(specId('about-team'));
    expect(about.map((revision) => revision.reason)).toEqual(['created', 'heal_approved']);
    expect(store.pendingHeal(specId('about-team'))).toBeNull();
    expect(first.summary.regression).toMatchObject({ healsApplied: 1, healsPending: 0 });

    // Second run: the generated specs are kept now; the kept heading spec heals and waits.
    routeOllama(server, {});
    const second = await run({
      llm: plannerOnly(),
      retry: (spec) =>
        spec.slug === 'home-heading' ? { healed: true, heals: [heal(spec)] } : undefined,
    });
    // The kept spec got the last passing fingerprint of its revision to heal from.
    expect(second.options.get('home-heading')?.healFingerprints).toEqual([
      { stepIndex: 1, fingerprint: FINGERPRINT },
    ]);
    expect(finished(second.events, 'home-heading')).toMatchObject({
      status: 'passed',
      heal: 'pending',
      note: 'passed with heal (pending approval)',
    });
    const pending = store.pendingHeal(specId('home-heading'));
    expect(pending?.steps[0]?.newLocator).toEqual(renamed);
    expect(store.revisions(specId('home-heading'))).toHaveLength(1);
    expect(second.summary.regression).toMatchObject({ kept: 6, healsPending: 1 });
    // Generated duplicates of kept specs are rejected by the seeded validator: nothing new ran.
    expect(second.summary.metrics.acceptedSpecs).toBe(0);
    expect(second.specsRun.filter((slug) => SPECS.some((spec) => spec.slug === slug))).toHaveLength(
      3,
    );
  });

  it('names the kept specs of the project in the generate prompt', async () => {
    routeOllama(server, {});
    await run({ llm: plannerOnly() });
    const kept = new SpecStore(db).keptIdentities(new SpecStore(db).spec(specId(HOME)).projectId);
    expect(kept.map((identity) => identity.slug)).toContain('about-team');

    server.requests.length = 0;
    routeOllama(server, {});
    await run({ llm: plannerOnly() });
    const generate = server.requests.filter((request) =>
      request.body.includes('Generate functional browser tests'),
    );
    expect(generate.length).toBeGreaterThan(0);
    const body = generate[0]?.body ?? '';
    for (const identity of kept) {
      expect(body).toContain(identity.slug);
      expect(body).toContain(identity.title);
    }
  });

  it('shows a seeded fix and a seeded regression in the History diff of two runs', async () => {
    const broken = new Set([ABOUT]);
    const specResult = (slug: string): SpecResult =>
      broken.has(slug)
        ? fakeResult(slug, 'failed', 'expected document status 2xx, got 500')
        : fakeResult(slug, 'passed');
    const first = await run({ browser: { specResult } });
    expect(first.summary.tests).toMatchObject({ passed: 2, failed: 1 });

    // The fix lands for /about while /contact regresses.
    broken.clear();
    broken.add(CONTACT);
    const second = await run({ browser: { specResult } });
    const diff = new SpecStore(db).diffRuns(first.runId, second.runId);
    expect(diff.fixed.map((entry) => entry.slug)).toEqual([ABOUT]);
    expect(diff.newFailures.map((entry) => entry.slug)).toEqual([CONTACT]);
    expect(diff.stillFailing).toEqual([]);
  });

  it('keeps attempt 1 failure when the run stops during the retry', async () => {
    const shot = 'runs/x/about/attempt-1.jpg';
    const browser = fakeBrowser({ pages: site });
    const control: { cancel?: () => void } = {};
    const stage: BrowserStage = {
      ...browser.stage,
      async runSpecWithRetry(pool, spec, runOptions, hooks) {
        const plain = await browser.stage.runSpec(pool, spec, runOptions);
        if (spec.slug !== ABOUT) {
          return { ...plain, attempts: 1, attemptResults: [plain], runnerFinding: null };
        }
        const first: SpecResult = {
          ...fakeResult(spec.slug, 'failed', 'heading missing'),
          evidence: [{ kind: 'screenshot', path: shot }],
        };
        hooks?.onFirstAttempt?.(first);
        // Attempt 2 never finishes: the run is stopped while it is running.
        control.cancel?.();
        return new Promise<RetriedSpecResult>(() => undefined);
      },
    };
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages: fakeStages(stage).stages,
      workers: 1,
    });
    const events: RunEvent[] = [];
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: project.root } },
      (event) => events.push(event),
    );
    control.cancel = () => {
      handle.cancel();
    };
    await handle.done;

    expect(finished(events, ABOUT)).toMatchObject({
      status: 'failed',
      errorMessage: 'heading missing',
    });
    const row = db.db
      .select()
      .from(testResults)
      .where(and(eq(testResults.runId, handle.runId), eq(testResults.status, 'failed')))
      .get();
    expect(row).toMatchObject({ errorMessage: 'heading missing' });
    const stored = db.db
      .select()
      .from(evidence)
      .where(eq(evidence.ownerId, row?.id ?? ''))
      .all();
    expect(stored.map((item) => item.pathOrJson)).toEqual([shot]);
  });
});
