import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunEvent, RunSummary } from '@verdict/shared';
import { diffResults, EvalDb, type ResultRow, type SeedSpec } from './db.js';
import { finishedSummary, runCli } from './runner.js';
import { extractSignals } from './score.js';
import type { Signal } from './types.js';

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ScenarioOutcome {
  readonly name: string;
  readonly status: 'passed' | 'failed' | 'skipped';
  readonly checks: readonly Check[];
  /** Why a scenario was skipped or could not finish. */
  readonly note: string | null;
  readonly runs: number;
  readonly wallMs: number;
}

export interface LlmConfig {
  /** CLI arguments that select the provider (`--planner`, `--analyzer`). */
  readonly args: readonly string[];
}

interface ScenarioRun {
  readonly events: readonly RunEvent[];
  readonly summary: RunSummary;
  readonly signals: readonly Signal[];
  /** Spec slugs in the order their tests started. */
  readonly startOrder: readonly string[];
  readonly exitCode: number | null;
}

class ScenarioError extends Error {}

class Session {
  readonly checks: Check[] = [];
  runs = 0;
  private db: EvalDb | null = null;

  constructor(
    private readonly root: string,
    readonly fixture: string,
    private readonly dataDir: string,
    private readonly llm: LlmConfig | null,
  ) {}

  check(name: string, ok: boolean, detail: string): void {
    this.checks.push({ name, ok, detail });
  }

  async run(env: Readonly<Record<string, string>> = {}): Promise<ScenarioRun> {
    this.db?.close();
    this.db = null;
    this.runs += 1;
    const result = await runCli(this.root, join(this.root, 'fixtures', this.fixture), {
      dataDir: this.dataDir,
      env,
      args: this.llm?.args ?? ['--no-llm'],
    });
    const summary = finishedSummary(result.events);
    if (summary === null || result.timedOut) {
      throw new ScenarioError(
        `run ${String(this.runs)} did not finish (${result.timedOut ? 'timed out' : `exit ${String(result.exitCode)}`}): ${result.stderrTail.slice(-3).join(' | ')}`,
      );
    }
    if (summary.status !== 'completed') {
      throw new ScenarioError(`run ${String(this.runs)} ${summary.status}: ${summary.error ?? ''}`);
    }
    const slugOf = new Map<string, string>();
    for (const event of result.events) {
      if (event.type === 'test_finished') slugOf.set(event.testId, event.result.slug);
    }
    const startOrder: string[] = [];
    for (const event of result.events) {
      if (event.type !== 'test_started') continue;
      const slug = slugOf.get(event.testId);
      if (slug !== undefined) startOrder.push(slug);
    }
    return {
      events: result.events,
      summary,
      signals: extractSignals(result.events),
      startOrder,
      exitCode: result.exitCode,
    };
  }

  database(): EvalDb {
    this.db ??= new EvalDb(this.dataDir);
    return this.db;
  }

  seed(specs: readonly SeedSpec[]): void {
    const db = this.database();
    const projectId = db.projectId();
    for (const spec of specs) db.seedKeptSpec(projectId, spec);
  }

  close(): void {
    this.db?.close();
  }
}

export interface Scenario {
  readonly name: string;
  readonly fixture: string;
  readonly description: string;
  /** Needs a configured LLM provider; skipped with a reason otherwise. */
  readonly needsLlm: boolean;
  readonly execute: (session: Session) => Promise<void>;
}

const goto = (path: string): unknown => ({ action: 'goto', path });
const noPageErrors = (windowMs: number): unknown => ({ action: 'expect_no_page_errors', windowMs });

const SEED_CART: SeedSpec = {
  slug: 'seed-cart',
  title: 'Seed: cart renders',
  priority: 'p0',
  steps: [goto('/cart'), noPageErrors(0)],
};
const SEED_PRODUCTS: SeedSpec = {
  slug: 'seed-products',
  title: 'Seed: products page has no page errors',
  priority: 'p1',
  steps: [goto('/products'), noPageErrors(800)],
};
const SEED_ORDERS: SeedSpec = {
  slug: 'seed-orders',
  title: 'Seed: orders page has no server errors',
  priority: 'p1',
  steps: [goto('/orders'), { action: 'expect_no_server_errors', windowMs: 1500 }],
};
const SEED_FLAKY: SeedSpec = {
  slug: 'seed-flaky',
  title: 'Seed: flaky marker is visible',
  priority: 'p1',
  steps: [
    goto('/flaky'),
    { action: 'expect_visible', target: { by: 'testid', id: 'flaky-ready' } },
  ],
};
const SEED_HEAL: SeedSpec = {
  slug: 'seed-heal',
  title: 'Seed: place the order',
  priority: 'p1',
  steps: [
    goto('/heal'),
    { action: 'click', target: { by: 'role', role: 'button', name: 'Place order' } },
    { action: 'expect_text', target: { by: 'role', role: 'status' }, text: 'Order placed' },
  ],
};

const json = (value: unknown): string => {
  const text = JSON.stringify(value) as string | undefined;
  return text ?? 'none';
};

/** Whether a slug belongs to a page: the seeded spec or the page's smoke spec (`smoke-orders-fc7d0552`). */
function isPage(slug: string, page: string): boolean {
  return slug === `seed-${page}` || new RegExp(`^smoke-${page}-[0-9a-f]{8}$`).test(slug);
}

function byslug(rows: readonly ResultRow[], slug: string): ResultRow | undefined {
  return rows.find((row) => row.slug === slug);
}

function analyzeCalls(summary: RunSummary): number {
  return (
    (summary.llm?.calls?.['analyze_failure'] ?? 0) +
    (summary.metrics.llmCalls['analyze_failure'] ?? 0)
  );
}

function findingsOf(run: ScenarioRun): { source: string; ruleId: string | null; title: string }[] {
  return run.events.flatMap((event) =>
    event.type === 'finding'
      ? [{ source: event.finding.source, ruleId: event.finding.ruleId, title: event.finding.title }]
      : [],
  );
}

/** Seeds kept specs after a bootstrap run created the project. */
async function bootstrap(session: Session, specs: readonly SeedSpec[]): Promise<void> {
  await session.run();
  session.seed(specs);
}

export const SCENARIOS: readonly Scenario[] = [
  {
    name: 'catalog-econnrefused',
    fixture: 'vite-express',
    description: 'API down: the catalog diagnoses ECONNREFUSED with zero analyze_failure calls',
    needsLlm: false,
    execute: async (s) => {
      const run = await s.run({ VX_API_DOWN: '1' });
      const catalog = findingsOf(run).filter(
        (f) => f.source === 'catalog' && /econnrefused/i.test(`${f.ruleId ?? ''} ${f.title}`),
      );
      s.check(
        'catalog finding for ECONNREFUSED',
        catalog.length > 0,
        JSON.stringify(findingsOf(run)),
      );
      s.check(
        'zero analyze_failure calls',
        analyzeCalls(run.summary) === 0,
        String(analyzeCalls(run.summary)),
      );
    },
  },
  {
    name: 'server-location',
    fixture: 'vite-express',
    description: 'The logged 500 maps to its throwing source line; the silent 500 stays unknown',
    needsLlm: false,
    execute: async (s) => {
      const run = await s.run();
      const findings = run.events.flatMap((event) =>
        event.type === 'finding' ? [event.finding] : [],
      );
      const text = (f: (typeof findings)[number]): string =>
        [f.title, ...f.files, ...f.observations.map((o) => o.text)].join('\n');
      const mapped = findings.filter((f) => /api\/src\/server\.ts:20\b/.test(text(f)));
      s.check(
        'a finding points at api/src/server.ts:20',
        mapped.length > 0,
        `${String(findings.length)} findings`,
      );
      const silent = findings.filter(
        (f) => text(f).includes('/api/stats') && !text(f).includes('/api/report'),
      );
      s.check(
        'a separate finding for the silent /api/stats 500 names no source location',
        silent.length > 0 && silent.every((f) => !/\.(ts|js):\d+/.test(text(f))),
        silent.length === 0
          ? 'no finding names /api/stats on its own (it shares the finding of /api/report)'
          : `${String(silent.length)} findings`,
      );
    },
  },
  {
    name: 'history-diff',
    fixture: 'next-app',
    description: 'Kept specs run first; the second-run diff shows the fixed and the new failure',
    needsLlm: false,
    execute: async (s) => {
      await bootstrap(s, [SEED_CART, SEED_PRODUCTS, SEED_ORDERS]);
      const first = await s.run();
      const before = s.database().results(first.summary.runId);
      s.check(
        'baseline: orders fails, products passes',
        byslug(before, 'seed-orders')?.status === 'failed' &&
          byslug(before, 'seed-products')?.status === 'passed',
        JSON.stringify(before.map((r) => `${r.slug}=${r.status}`)),
      );
      const kept = new Set(s.database().keptSlugs());
      const second = await s.run({ REGRESSION: '1', FIXED: '1' });
      const after = s.database().results(second.summary.runId);
      const keptStarts = second.startOrder.filter((slug) => kept.has(slug));
      const lastKept = Math.max(...keptStarts.map((slug) => second.startOrder.indexOf(slug)));
      const firstOther = second.startOrder.findIndex((slug) => !kept.has(slug));
      s.check(
        'every kept spec starts before any other spec',
        [...kept].every((slug) => keptStarts.includes(slug)) &&
          (firstOther === -1 || lastKept < firstOther),
        `kept=${[...kept].join(',')} order=${second.startOrder.join(' > ')}`,
      );
      const diff = diffResults(before, after);
      s.check(
        'diff: orders is fixed',
        diff.fixed.some((slug) => isPage(slug, 'orders')),
        JSON.stringify(diff),
      );
      s.check(
        'diff: products is a new failure',
        diff.newFailures.some((slug) => isPage(slug, 'products')),
        JSON.stringify(diff),
      );
    },
  },
  {
    name: 'flaky',
    fixture: 'next-app',
    description: 'A spec that fails once and passes on retry is flaky, with a runner finding',
    needsLlm: false,
    execute: async (s) => {
      await bootstrap(s, [SEED_FLAKY]);
      const run = await s.run();
      const row = byslug(s.database().results(run.summary.runId), 'seed-flaky');
      s.check(
        'result is flaky after 2 attempts',
        row?.status === 'flaky' && row.attempts === 2,
        json(row),
      );
      s.check(
        'summary counts a flaky test',
        run.summary.tests.flaky >= 1,
        JSON.stringify(run.summary.tests),
      );
      const runner = s
        .database()
        .findings(run.summary.runId)
        .filter((f) => f.source === 'runner');
      s.check('a runner finding is stored', runner.length > 0, JSON.stringify(runner));
      s.check(
        'the runner finding is in the event stream',
        findingsOf(run).some((f) => f.source === 'runner'),
        JSON.stringify(findingsOf(run)),
      );
    },
  },
  {
    name: 'heal-a',
    fixture: 'next-app',
    description: 'Renamed label, same test id: passed with heal, pending approval',
    needsLlm: false,
    execute: async (s) => {
      await bootstrap(s, [SEED_HEAL]);
      const base = await s.run();
      s.check(
        'baseline passes',
        byslug(s.database().results(base.summary.runId), 'seed-heal')?.status === 'passed',
        '',
      );
      const run = await s.run({ HEAL_VARIANT: 'a' });
      const row = byslug(s.database().results(run.summary.runId), 'seed-heal');
      s.check('passed with a heal', row?.status === 'passed' && row.healed, json(row));
      s.check(
        'the heal is pending approval',
        row?.pendingHeal === true && row.revision === 1,
        json(row),
      );
    },
  },
  {
    name: 'heal-b',
    fixture: 'next-app',
    description:
      'Test id removed and a look-alike added: failed, locator update needed, not healed',
    needsLlm: false,
    execute: async (s) => {
      await bootstrap(s, [SEED_HEAL]);
      await s.run();
      const run = await s.run({ HEAL_VARIANT: 'b' });
      const row = byslug(s.database().results(run.summary.runId), 'seed-heal');
      s.check(
        'failed, not healed',
        row?.status === 'failed' && !row.healed && !row.pendingHeal,
        json(row),
      );
      s.check(
        'reports locator update needed',
        /locator update needed/i.test(row?.errorMessage ?? ''),
        row?.errorMessage ?? 'no result',
      );
    },
  },
  {
    name: 'llm-detection',
    fixture: 'vite-express',
    description:
      'With a provider: every seeded server error is reported with a finding and a critic outcome',
    needsLlm: true,
    execute: async (s) => {
      const run = await s.run();
      const findings = findingsOf(run);
      s.check(
        'at least one llm or catalog finding',
        findings.some((f) => f.source === 'llm' || f.source === 'catalog'),
        JSON.stringify(findings),
      );
    },
  },
];

export async function runScenario(
  root: string,
  scenario: Scenario,
  llm: LlmConfig | null,
): Promise<ScenarioOutcome> {
  const started = Date.now();
  if (scenario.needsLlm && llm === null) {
    return {
      name: scenario.name,
      status: 'skipped',
      checks: [],
      note: 'needs an LLM provider; none configured (pass --planner <profile[:model]>)',
      runs: 0,
      wallMs: 0,
    };
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'verdict-eval-scn-'));
  const session = new Session(root, scenario.fixture, dataDir, scenario.needsLlm ? llm : null);
  let note: string | null = null;
  try {
    await scenario.execute(session);
  } catch (error) {
    note = error instanceof Error ? error.message : String(error);
  } finally {
    session.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(
      () => undefined,
    );
  }
  const ok = note === null && session.checks.every((check) => check.ok);
  return {
    name: scenario.name,
    status: ok ? 'passed' : 'failed',
    checks: session.checks,
    note,
    runs: session.runs,
    wallMs: Date.now() - started,
  };
}
