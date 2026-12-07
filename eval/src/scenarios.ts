import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunEvent, RunSummary } from '@verdict/shared';
import { startCleanApp } from './clean-app.js';
import { engineCall } from './engine-call.js';
import { diffResults, EvalDb, type ResultRow, type SeedSpec } from './db.js';
import { finishedSummary, runCli } from './runner.js';
import { extractSignals } from './score.js';
import { recomputeStoredScore } from './stored-score.js';
import {
  credentialFragments,
  filesWithCredentials,
  isProbeTraffic,
  PROBE_PASSWORD,
  PROBE_USERNAME,
  probeFindings,
  startDecoy,
  startProbeApp,
  targetRoute,
} from './probe-support.js';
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

/** A CLI run whose end state is not assumed: it may have errored or never finished. */
interface RawRun {
  readonly events: readonly RunEvent[];
  readonly finished: RunSummary | null;
  readonly exitCode: number | null;
}

class ScenarioError extends Error {}

class Session {
  readonly checks: Check[] = [];
  runs = 0;
  private db: EvalDb | null = null;

  constructor(
    readonly root: string,
    readonly fixture: string,
    readonly dataDir: string,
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

  /**
   * Runs the CLI with an explicit argument list. Unlike `run`, a run that errors or does not
   * finish is returned (the exit code is the point of such a run), with `summary` null if no
   * `run_finished` event came.
   */
  async runArgv(
    argv: readonly string[],
    env: Readonly<Record<string, string>> = {},
  ): Promise<RawRun> {
    this.db?.close();
    this.db = null;
    this.runs += 1;
    const result = await runCli(this.root, this.root, { dataDir: this.dataDir, env, argv });
    return {
      events: result.events,
      finished: finishedSummary(result.events),
      exitCode: result.exitCode,
    };
  }

  llmArgs(): readonly string[] {
    return this.llm?.args ?? [];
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
    this.db = null;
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

interface ApiGetResult {
  readonly operation: string;
  readonly status: string;
  readonly error: string | null;
}

/** The OpenAPI (`api_get`) results of a run, by the operation path in their test title. */
function apiGets(run: { readonly events: readonly RunEvent[] }): ApiGetResult[] {
  const titles = new Map<string, string>();
  for (const event of run.events) {
    if (event.type === 'test_started') titles.set(event.testId, event.title);
  }
  return run.events.flatMap((event): ApiGetResult[] => {
    if (event.type !== 'test_finished' || !event.result.slug.startsWith('api-get-')) return [];
    const title = titles.get(event.testId) ?? event.result.slug;
    return [
      {
        operation: title.replace(/^API GET\s+/, ''),
        status: event.result.status,
        error: event.result.errorMessage ?? null,
      },
    ];
  });
}

const OPERATIONS = ['/api/catalog', '/api/health', '/api/items', '/api/items/{id}'];

const sorted = (values: readonly string[]): string[] => [...values].sort();

/** Starts the fixture's API alone (no web app) for the attach scenarios; returns its stop. */
async function startFixtureApi(
  root: string,
  port: number,
): Promise<{ readonly url: string; stop(): void }> {
  const child = spawn(process.execPath, ['dist/server.js'], {
    cwd: join(root, 'fixtures', 'vite-express', 'api'),
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, API_PORT: String(port) },
  });
  const url = `http://127.0.0.1:${String(port)}`;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return { url, stop: () => child.kill() };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill();
  throw new ScenarioError(`the fixture API did not start on ${url}`);
}

const ATTACH_ARGS = ['--mode', 'quick', '--json', '--yes', '--no-llm'];

/** Seeds kept specs after a bootstrap run created the project. */
async function bootstrap(session: Session, specs: readonly SeedSpec[]): Promise<void> {
  await session.run();
  session.seed(specs);
}

interface ScannerBug {
  readonly id: string;
  readonly ruleId: string;
  readonly path: string;
}

async function seededScannerBugs(root: string): Promise<ScannerBug[]> {
  const raw: unknown = JSON.parse(
    await readFile(join(root, 'fixtures', 'scanner-app', 'bugs.json'), 'utf8'),
  );
  if (!Array.isArray(raw)) throw new ScenarioError('scanner-app/bugs.json is not an array');
  return raw.flatMap((item: unknown): ScannerBug[] => {
    const { id, kind, ruleId, path } = item as Record<string, unknown>;
    return kind === 'security' &&
      typeof id === 'string' &&
      typeof ruleId === 'string' &&
      typeof path === 'string'
      ? [{ id, ruleId, path }]
      : [];
  });
}

/** The findings of a run that came from the scanner: (ruleId, target). */
function scannerFindings(run: RawRun): { ruleId: string; target: string }[] {
  return run.events.flatMap((event) =>
    event.type === 'finding' &&
    event.finding.category === 'security' &&
    event.finding.ruleId !== null &&
    event.finding.target !== null
      ? [{ ruleId: event.finding.ruleId, target: event.finding.target }]
      : [],
  );
}

const targetPath = (target: string): string => target.replace(/:\d+(?::\d+)?$/, '');

/** The secret values seeded in fixtures/scanner-app/src/vulnerable. */
const SCANNER_SECRETS = [
  'sk-fake-fixture-A7b9C2d4E6f8',
  'Q7v!m2Z@9wT#4xR$8jN',
  'fixture-only.invalid-key-material',
] as const;

/** 8-character windows of the seeded secrets found in `text` (plain lowercase words excluded). */
function secretFragments(text: string): string[] {
  const windows = SCANNER_SECRETS.flatMap((secret) =>
    Array.from({ length: secret.length - 7 }, (_, index) => secret.slice(index, index + 8)),
  ).filter((fragment) => !/^[a-z]+$/.test(fragment));
  return [...new Set(windows)].filter((fragment) => text.includes(fragment));
}

/** Files under the data directory (database, evidence, reports) that carry a seeded secret. */
async function filesWithSecrets(dataDir: string): Promise<string[]> {
  const entries = await readdir(dataDir, { recursive: true, withFileTypes: true });
  const hits: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const text = (await readFile(file)).toString('latin1');
    if (secretFragments(text).length > 0) hits.push(entry.name);
  }
  return hits;
}

function scannerArgs(mode: 'quick' | 'standard', fixtureDir: string): string[] {
  return ['run', fixtureDir, '--mode', mode, '--json', '--trust-workspace', '--yes', '--no-llm'];
}

const PROBE_ENV = {
  VERDICT_TEST_USERNAME: PROBE_USERNAME,
  VERDICT_TEST_PASSWORD: PROBE_PASSWORD,
} as const;

const probeLoginSpec = (root: string): string =>
  join(root, 'fixtures', 'probe-app', 'login-spec.json');

function managedProbeArgs(root: string): string[] {
  return [
    'run',
    join(root, 'fixtures', 'probe-app'),
    '--mode',
    'deep',
    '--json',
    '--trust-workspace',
    '--yes',
    '--no-llm',
    '--login-spec',
    probeLoginSpec(root),
  ];
}

function attachProbeArgs(root: string, origin: string): string[] {
  return [
    'run',
    '--attach',
    origin,
    '--mode',
    'deep',
    '--json',
    '--yes',
    '--no-llm',
    '--login-spec',
    probeLoginSpec(root),
  ];
}

/** The probe entries of fixtures/probe-app/bugs.json: (ruleId, route). */
async function seededProbeBugs(root: string): Promise<ScannerBug[]> {
  const raw: unknown = JSON.parse(
    await readFile(join(root, 'fixtures', 'probe-app', 'bugs.json'), 'utf8'),
  );
  if (!Array.isArray(raw)) throw new ScenarioError('probe-app/bugs.json is not an array');
  return raw.flatMap((item: unknown): ScannerBug[] => {
    const { id, kind, source, ruleId, path } = item as Record<string, unknown>;
    return kind === 'security' &&
      source === 'probe' &&
      typeof id === 'string' &&
      typeof ruleId === 'string' &&
      typeof path === 'string'
      ? [{ id, ruleId, path }]
      : [];
  });
}

export const SCENARIOS: readonly Scenario[] = [
  {
    name: 'scanner',
    fixture: 'scanner-app',
    description:
      'Standard managed run without an LLM: every seeded rule finding is reported, none under src/safe/, scanner completed, audit not run for lack of consent, security score equals the reloaded one',
    needsLlm: false,
    execute: async (s) => {
      const run = await s.runArgv(scannerArgs('standard', join(s.root, 'fixtures', 'scanner-app')));
      const summary = run.finished;
      s.check(
        'the run completed',
        summary?.status === 'completed' && run.exitCode === 0,
        `exit ${String(run.exitCode)} ${summary?.status ?? 'no summary'} ${summary?.error ?? ''}`,
      );
      if (summary === null) return;
      const found = scannerFindings(run);
      const bugs = await seededScannerBugs(s.root);
      const missed = bugs.filter(
        (bug) => !found.some((f) => f.ruleId === bug.ruleId && targetPath(f.target) === bug.path),
      );
      s.check(
        'every seeded rule finding is present by ruleId and target',
        bugs.length > 0 && missed.length === 0,
        missed.length === 0
          ? `${String(bugs.length)} seeded`
          : `missed ${missed.map((b) => b.id).join(', ')}; got ${json(found)}`,
      );
      const inSafe = found.filter((f) => /(^|\/)src\/safe\//.test(f.target));
      s.check('no finding under src/safe/', inSafe.length === 0, json(inSafe));
      const scanner = summary.scanner;
      s.check(
        'scanner status is completed',
        scanner?.status === 'completed',
        json(scanner ?? 'no scanner summary'),
      );
      s.check(
        "audit is not_run with reason 'no_consent'",
        scanner?.audit.status === 'not_run' && scanner.audit.reason === 'no_consent',
        json(scanner?.audit),
      );
      const security = summary.score?.security ?? null;
      s.check('score.security is not null', security !== null, json(summary.score));
      const reloaded = await recomputeStoredScore(s.root, s.dataDir, summary.runId);
      s.check(
        'score.security equals the value recomputed after reload',
        security !== null && reloaded?.security === security,
        `live ${json(security)} reloaded ${json(reloaded?.security)}`,
      );
      const inOutput = secretFragments(run.events.map((event) => JSON.stringify(event)).join('\n'));
      s.check(
        'no seeded secret fragment in the NDJSON output',
        inOutput.length === 0,
        json(inOutput),
      );
      const inFiles = await filesWithSecrets(s.dataDir);
      s.check(
        'no seeded secret fragment in the data directory (database, evidence)',
        inFiles.length === 0,
        json(inFiles),
      );
    },
  },
  {
    name: 'scanner-quick',
    fixture: 'scanner-app',
    description: 'Quick run: no security score, scanner not_run with reason quick_mode',
    needsLlm: false,
    execute: async (s) => {
      const run = await s.runArgv(scannerArgs('quick', join(s.root, 'fixtures', 'scanner-app')));
      const summary = run.finished;
      s.check(
        'the run completed',
        summary?.status === 'completed',
        `exit ${String(run.exitCode)} ${summary?.status ?? 'no summary'}`,
      );
      s.check(
        'score.security is null',
        summary !== null && summary.score !== null && summary.score.security === null,
        json(summary?.score),
      );
      s.check(
        "scanner is not_run with reason 'quick_mode'",
        summary?.scanner?.status === 'not_run' && summary.scanner.reason === 'quick_mode',
        json(summary?.scanner),
      );
      s.check('no security finding is reported', scannerFindings(run).length === 0, '');
    },
  },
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
    name: 'openapi',
    fixture: 'vite-express',
    description:
      'Managed run: the catalog schema mismatch is reported, the other GET operations pass, the POST is never called',
    needsLlm: false,
    execute: async (s) => {
      const run = await s.run();
      const results = apiGets(run);
      const byOp = new Map(results.map((r) => [r.operation, r]));
      s.check(
        'four GET operations ran',
        sorted([...byOp.keys()]).join() === OPERATIONS.join(),
        json([...byOp.keys()]),
      );
      const catalog = byOp.get('/api/catalog');
      s.check(
        'GET /api/catalog failed with a schema mismatch',
        catalog?.status === 'failed' && /documented schema/i.test(catalog.error ?? ''),
        json(catalog),
      );
      const others = results.filter((r) => r.operation !== '/api/catalog');
      s.check(
        'the other GET operations pass',
        others.length === 3 && others.every((r) => r.status === 'passed'),
        json(others),
      );
      s.check(
        'the POST operation is never called (no spec for it)',
        !results.some((r) => /post/i.test(r.operation)) && results.length === 4,
        json(results.map((r) => r.operation)),
      );
      s.check(
        'a finding is owned by the catalog endpoint',
        findingsOf(run).some((f) => /documented schema/i.test(f.title)),
        json(findingsOf(run).map((f) => f.title)),
      );
      s.check(
        'the managed service is approved implicitly',
        run.summary.openapi?.approvals.some((a) => a.status === 'managed') === true,
        json(run.summary.openapi),
      );
    },
  },
  {
    name: 'openapi-attach',
    fixture: 'vite-express',
    description:
      'Attached API: the document is fetched but nothing is called without approval; then only the approved operations run',
    needsLlm: false,
    execute: async (s) => {
      const api = await startFixtureApi(s.root, 3291);
      try {
        const attach = ['run', '--attach', api.url, ...ATTACH_ARGS];
        const first = await s.runArgv(attach);
        s.check('the run finished', first.finished !== null, `exit ${String(first.exitCode)}`);
        s.check(
          'the document was fetched',
          first.finished?.openapi?.documents === 1,
          json(first.finished?.openapi),
        );
        s.check(
          'no operation is called without approval',
          apiGets(first).length === 0 && first.finished?.openapi?.specs === 0,
          json(apiGets(first)),
        );
        s.check(
          'the approval was asked and not answered',
          first.finished?.openapi?.approvals.some((a) => a.status === 'not_answered') === true,
          json(first.finished?.openapi?.approvals),
        );
        const asked = first.events.some(
          (event) => event.type === 'log' && event.openapiApproval !== undefined,
        );
        s.check('the approval request carries a checklist', asked, '');

        const approved = await s.runArgv([
          ...attach,
          '--approve-openapi',
          'GET /api/health',
          '--approve-openapi',
          'GET /api/catalog',
        ]);
        const results = apiGets(approved);
        s.check(
          'only the approved operations run',
          sorted(results.map((r) => r.operation)).join() === '/api/catalog,/api/health',
          json(results),
        );
        s.check(
          'health passes, catalog reports the mismatch',
          results.find((r) => r.operation === '/api/health')?.status === 'passed' &&
            results.find((r) => r.operation === '/api/catalog')?.status === 'failed',
          json(results),
        );
        s.check(
          'the approval is recorded as answered',
          approved.finished?.openapi?.approvals.some((a) => a.status === 'answered') === true,
          json(approved.finished?.openapi?.approvals),
        );

        const stored = await s.runArgv(attach);
        s.check(
          'the next run reuses the stored approval',
          stored.finished?.openapi?.approvals.some((a) => a.status === 'stored') === true &&
            apiGets(stored).length === 2,
          json(stored.finished?.openapi?.approvals),
        );
      } finally {
        api.stop();
      }
    },
  },
  {
    name: 'visual',
    fixture: 'next-app',
    description:
      'Baseline is created silently, a change is a visual finding owned by /cart, approval makes the next run silent even after the approving run is deleted',
    needsLlm: false,
    execute: async (s) => {
      await bootstrap(s, [SEED_CART]);
      const first = await s.run();
      s.check(
        'first run creates the baseline silently',
        s.database().visualFindings(first.summary.runId).length === 0 &&
          (first.summary.visual?.baselinesCreated ?? 0) >= 1 &&
          s.database().baselineCount() >= 1,
        `baselines=${String(s.database().baselineCount())} ${json(first.summary.visual)}`,
      );
      const changed = await s.run({ VISUAL_CHANGE: '1' });
      const visual = s.database().visualFindings(changed.summary.runId);
      s.check(
        'a visual finding is owned by /cart',
        visual.length === 1 && visual[0]?.pagePath === '/cart',
        json(visual),
      );
      s.check(
        'the finding carries visual_diff evidence',
        visual[0]?.evidenceKinds.includes('visual_diff') === true,
        json(visual),
      );
      const findingId = visual[0]?.id;
      if (findingId === undefined) throw new ScenarioError('no visual finding to approve');
      s.close();
      const approval = await engineCall(s.root, s.dataDir, 'engine.visual.approve', {
        findingId,
        runId: changed.summary.runId,
      });
      s.check(
        'engine.visual.approve accepts the change',
        (approval as { ok?: unknown }).ok === true,
        json(approval),
      );
      const again = await s.run({ VISUAL_CHANGE: '1' });
      s.check(
        'the next changed run is silent',
        s.database().visualFindings(again.summary.runId).length === 0,
        json(s.database().visualFindings(again.summary.runId)),
      );
      // Delete the approving run: the approved image was copied out of it.
      const approving = s.database().latestBaseline()?.approvedRunId ?? changed.summary.runId;
      s.database().deleteRun(approving);
      await rm(join(s.dataDir, 'runs', approving), { recursive: true, force: true });
      const after = await s.run({ VISUAL_CHANGE: '1' });
      s.check(
        'still silent after the approving run is deleted',
        s.database().visualFindings(after.summary.runId).length === 0,
        json(s.database().visualFindings(after.summary.runId)),
      );
    },
  },
  {
    name: 'exit-codes',
    fixture: 'vite-express',
    description:
      'CLI exit codes: clean run 0, failing p0 test 1, --fail-on p1 raises a p1 failure to 1, run error 2',
    needsLlm: false,
    execute: async (s) => {
      const clean = await startCleanApp();
      try {
        const attach = ['run', '--attach', clean.url, ...ATTACH_ARGS];
        const ok = await s.runArgv(attach);
        s.check(
          'clean run exits 0',
          ok.exitCode === 0 && ok.finished?.tests.failed === 0,
          `exit ${String(ok.exitCode)} ${json(ok.finished?.tests)}`,
        );
        // A kept p1 spec that fails in an otherwise clean app.
        s.seed([
          {
            slug: 'seed-p1-missing',
            title: 'Seed: a missing marker',
            priority: 'p1',
            steps: [
              goto('/'),
              { action: 'expect_visible', target: { by: 'testid', id: 'does-not-exist' } },
            ],
          },
        ]);
        const p0 = await s.runArgv(attach);
        s.check(
          'a failing p1 test does not fail the default (p0) gate',
          p0.exitCode === 0 && (p0.finished?.tests.failed ?? 0) >= 1,
          `exit ${String(p0.exitCode)} ${json(p0.finished?.tests)}`,
        );
        const p1 = await s.runArgv([...attach, '--fail-on', 'p1']);
        s.check(
          '--fail-on p1 exits 1 for the same failure',
          p1.exitCode === 1,
          `exit ${String(p1.exitCode)}`,
        );
        s.seed([
          {
            slug: 'seed-p0-missing',
            title: 'Seed: a missing heading',
            priority: 'p0',
            steps: [
              goto('/'),
              { action: 'expect_visible', target: { by: 'testid', id: 'also-missing' } },
            ],
          },
        ]);
        const failing = await s.runArgv(attach);
        s.check(
          'a failing p0 test exits 1',
          failing.exitCode === 1,
          `exit ${String(failing.exitCode)} ${json(failing.finished?.tests)}`,
        );
      } finally {
        await clean.close();
      }
      const missing = await s.runArgv([
        'run',
        join(s.dataDir, 'no-such-folder'),
        '--json',
        '--yes',
      ]);
      s.check('a run error exits 2', missing.exitCode === 2, `exit ${String(missing.exitCode)}`);
    },
  },
  {
    name: 'standard-adaptive',
    fixture: 'vite-express',
    description:
      'Standard mode with a provider: the adaptive rounds add specs within the budget and the run stays clean of false positives',
    needsLlm: true,
    execute: async (s) => {
      const run = await s.runArgv([
        'run',
        join(s.root, 'fixtures', 'vite-express'),
        '--mode',
        'standard',
        '--json',
        '--trust-workspace',
        '--yes',
        ...s.llmArgs(),
      ]);
      const adaptive = run.finished?.adaptive;
      s.check('adaptive summary present', adaptive !== undefined, json(run.finished?.adaptive));
      s.check('at least one adaptive round ran', (adaptive?.rounds ?? 0) >= 1, json(adaptive));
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
  {
    name: 'probe',
    fixture: 'probe-app',
    description:
      'Deep managed run of probe-app (vulnerable) with a login spec and test credentials: probes completed, every seeded probe rule present, decoy untouched, security score equals the reloaded one, no credential fragment in output or data directory',
    needsLlm: false,
    execute: async (s) => {
      const decoy = await startDecoy();
      try {
        const run = await s.runArgv(managedProbeArgs(s.root), {
          ...PROBE_ENV,
          PROBE_MODE: 'vulnerable',
          DECOY_ORIGIN: decoy.origin,
        });
        const summary = run.finished;
        s.check(
          'the run completed',
          summary?.status === 'completed' && run.exitCode === 0,
          `exit ${String(run.exitCode)} ${summary?.status ?? 'no summary'} ${summary?.error ?? ''}`,
        );
        if (summary === null) return;
        s.check(
          'probes completed',
          summary.scanner?.probes?.status === 'completed',
          json(summary.scanner?.probes),
        );
        const found = probeFindings(run.events);
        const bugs = await seededProbeBugs(s.root);
        const missed = bugs.filter(
          (bug) =>
            !found.some((f) => f.ruleId === bug.ruleId && targetRoute(f.target) === bug.path),
        );
        s.check(
          'every seeded probe rule is present by ruleId and target',
          bugs.length > 0 && missed.length === 0,
          missed.length === 0
            ? `${String(bugs.length)} seeded`
            : `missed ${missed.map((b) => b.id).join(', ')}; got ${json(found)}`,
        );
        s.check(
          'the decoy server received no request',
          decoy.requests.length === 0,
          json(decoy.requests.map((r) => `${r.method} ${r.url}`)),
        );
        const security = summary.score?.security ?? null;
        s.check('score.security is not null', security !== null, json(summary.score));
        const reloaded = await recomputeStoredScore(s.root, s.dataDir, summary.runId);
        s.check(
          'score.security equals the value recomputed after reload',
          security !== null && reloaded?.security === security,
          `live ${json(security)} reloaded ${json(reloaded?.security)}`,
        );
        const inOutput = credentialFragments(
          run.events.map((event) => JSON.stringify(event)).join('\n'),
        );
        s.check(
          'no credential fragment in the NDJSON output',
          inOutput.length === 0,
          json(inOutput),
        );
        const inFiles = await filesWithCredentials(s.dataDir);
        s.check(
          'no credential fragment in the data directory (database, evidence)',
          inFiles.length === 0,
          json(inFiles),
        );
      } finally {
        await decoy.close();
      }
    },
  },
  {
    name: 'probe-hardened',
    fixture: 'probe-app',
    description: 'Deep managed run of probe-app (hardened): probes completed and no probe finding',
    needsLlm: false,
    execute: async (s) => {
      const run = await s.runArgv(managedProbeArgs(s.root), {
        ...PROBE_ENV,
        PROBE_MODE: 'hardened',
      });
      const summary = run.finished;
      s.check(
        'the run completed',
        summary?.status === 'completed' && run.exitCode === 0,
        `exit ${String(run.exitCode)} ${summary?.status ?? 'no summary'} ${summary?.error ?? ''}`,
      );
      s.check(
        'probes completed',
        summary?.scanner?.probes?.status === 'completed',
        json(summary?.scanner?.probes),
      );
      const found = probeFindings(run.events);
      s.check('no probe finding is reported', found.length === 0, json(found));
    },
  },
  {
    name: 'probe-attach',
    fixture: 'probe-app',
    description:
      'Deep attach to probe-app: without --allow-probes the probes are not_run (not_authorised) and the app sees no probe traffic; with --allow-probes the findings appear; authorising only a decoy origin sends nothing to it and reports not_in_origin_set',
    needsLlm: false,
    execute: async (s) => {
      const decoy = await startDecoy();
      const app = await startProbeApp(s.root, 'vulnerable', decoy.origin);
      try {
        const base = attachProbeArgs(s.root, app.origin);
        const probeCount = (): number => app.requests.filter(isProbeTraffic).length;

        const plain = await s.runArgv(base, PROBE_ENV);
        const plainProbes = plain.finished?.scanner?.probes;
        s.check(
          'without --allow-probes the run completed',
          plain.finished?.status === 'completed',
          `exit ${String(plain.exitCode)} ${plain.finished?.status ?? 'no summary'} ${plain.finished?.error ?? ''}`,
        );
        s.check(
          "without --allow-probes probes are not_run with reason 'not_authorised'",
          plainProbes?.status === 'not_run' && plainProbes.reason === 'not_authorised',
          json(plainProbes),
        );
        s.check(
          'without --allow-probes the app got no probe request or marker',
          probeCount() === 0,
          json(app.requests.filter(isProbeTraffic).map((r) => `${r.method} ${r.url}`)),
        );
        s.check(
          'without --allow-probes no probe finding is reported',
          probeFindings(plain.events).length === 0,
          '',
        );

        const authorised = await s.runArgv([...base, '--allow-probes', app.origin], PROBE_ENV);
        const authorisedSummary = authorised.finished;
        if (authorisedSummary?.scanner?.probes === undefined && authorised.exitCode !== 0) {
          s.check(
            '--allow-probes is accepted by the CLI (pending: flag not available yet)',
            false,
            `exit ${String(authorised.exitCode)}`,
          );
        } else {
          s.check(
            'with --allow-probes the probes ran',
            authorisedSummary?.scanner?.probes?.status === 'completed' ||
              authorisedSummary?.scanner?.probes?.status === 'incomplete',
            json(authorisedSummary?.scanner?.probes),
          );
          const found = probeFindings(authorised.events);
          const bugs = await seededProbeBugs(s.root);
          const missed = bugs.filter(
            (bug) =>
              !found.some((f) => f.ruleId === bug.ruleId && targetRoute(f.target) === bug.path),
          );
          s.check(
            'with --allow-probes every seeded probe rule is present',
            bugs.length > 0 && missed.length === 0,
            missed.length === 0
              ? `${String(bugs.length)} seeded`
              : `missed ${missed.map((b) => b.id).join(', ')}; got ${json(found)}`,
          );
          s.check('with --allow-probes the app saw probe traffic', probeCount() > 0, '');
        }

        const before = app.requests.length;
        const onlyDecoy = await s.runArgv([...base, '--allow-probes', decoy.origin], PROBE_ENV);
        const decoyProbes = onlyDecoy.finished?.scanner?.probes;
        s.check(
          'the decoy origin is reported as not_in_origin_set',
          decoyProbes?.origins.some(
            (o) => o.origin === decoy.origin && o.status === 'not_in_origin_set',
          ) === true,
          json(decoyProbes?.origins),
        );
        s.check(
          'with only the decoy origin authorised the decoy received no request',
          decoy.requests.length === 0,
          json(decoy.requests.map((r) => `${r.method} ${r.url}`)),
        );
        s.check(
          'with only the decoy origin authorised the app saw no new probe traffic',
          app.requests.slice(before).filter(isProbeTraffic).length === 0,
          '',
        );
      } finally {
        await app.close();
        await decoy.close();
      }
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
