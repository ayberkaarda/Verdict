import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { RunEvent } from '@verdict/shared';
import { FIXTURES, prepareFixture } from './prepare.js';
import { finishedSummary, runCli } from './runner.js';
import { findingShare, reportBug } from './report.js';
import { runScenario, SCENARIOS, type LlmConfig, type ScenarioOutcome } from './scenarios.js';
import { extractSignals, scoreSignals } from './score.js';
import { BUG_KINDS, SCENARIO_KINDS, type FixtureResult, type SeededBug } from './types.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const resultsDir = join(root, 'eval', 'results');

async function loadBugs(fixture: string): Promise<SeededBug[]> {
  const raw: unknown = JSON.parse(
    await readFile(join(root, 'fixtures', fixture, 'bugs.json'), 'utf8'),
  );
  if (!Array.isArray(raw)) throw new Error(`${fixture}/bugs.json is not an array`);
  return raw.map((item: unknown): SeededBug => {
    const bug = item as Partial<Record<keyof SeededBug, unknown>>;
    const { id, kind, path, detail } = bug;
    if (
      typeof id !== 'string' ||
      typeof path !== 'string' ||
      typeof detail !== 'string' ||
      ![...BUG_KINDS, ...SCENARIO_KINDS].some((known) => known === kind)
    ) {
      throw new Error(`${fixture}/bugs.json has an invalid entry`);
    }
    const extra = item as Record<string, unknown>;
    const { scenario, env, location, expectedSource, ruleId, line } = extra;
    return {
      id,
      kind: kind as SeededBug['kind'],
      path,
      detail,
      ...(typeof ruleId === 'string' ? { ruleId } : {}),
      ...(typeof line === 'number' ? { line } : {}),
      ...(typeof scenario === 'string' ? { scenario } : {}),
      ...(typeof env === 'object' && env !== null ? { env: env as Record<string, string> } : {}),
      ...(location === null ? { location: null } : {}),
      ...(typeof location === 'object' && location !== null
        ? { location: location as { file: string; line: number } }
        : {}),
      ...(typeof expectedSource === 'string' ? { expectedSource } : {}),
    };
  });
}

function phaseTimes(events: readonly RunEvent[]): Record<string, number> {
  const start = new Map<string, number>();
  const out: Record<string, number> = {};
  for (const event of events) {
    if (event.type !== 'phase') continue;
    if (event.status === 'started') start.set(event.phase, event.elapsedMs);
    else if (event.status === 'done') {
      const began = start.get(event.phase);
      if (began !== undefined) out[event.phase] = event.elapsedMs - began;
    }
  }
  return out;
}

function eventLine(event: RunEvent): string {
  return JSON.stringify(event).slice(0, 240);
}

async function evaluate(fixture: string, date: string): Promise<FixtureResult> {
  const bugs = await loadBugs(fixture);
  const run = await runCli(root, join(root, 'fixtures', fixture));
  const summary = finishedSummary(run.events);
  const signals = extractSignals(run.events);
  let error: string | null = null;
  const reused = run.events.find(
    (event) => event.type === 'service_status' && event.status === 'reused',
  );
  if (reused?.type === 'service_status') {
    // Scoring a listener Verdict did not start would measure some other app.
    error = `service ${reused.service} reused a foreign listener on ${reused.url ?? 'an unknown URL'}, not the fixture`;
  } else if (run.timedOut) error = 'the run timed out';
  else if (summary === null) error = `no run_finished event (exit ${String(run.exitCode)})`;
  else if (summary.status !== 'completed') {
    error = `run ${summary.status}${summary.error === null ? '' : `: ${summary.error}`}`;
  } else if (run.exitCode !== 0) error = `CLI exit code ${String(run.exitCode)}`;
  return {
    fixture,
    date,
    ok: error === null,
    error,
    runStatus: summary?.status ?? null,
    partial: summary?.partial ?? false,
    score: scoreSignals(bugs, signals),
    bugs: bugs.filter((bug) => bug.scenario === undefined).map((bug) => reportBug(bug, signals)),
    findings: findingShare(signals),
    times: {
      totalMs: summary?.metrics.totalMs ?? run.wallMs,
      firstDiagnosticMs: summary?.metrics.firstDiagnosticMs ?? null,
      phaseMs: summary?.metrics.phaseMs ?? phaseTimes(run.events),
      wallMs: run.wallMs,
    },
    eventTail:
      error === null ? [] : [...run.events.slice(-15).map(eventLine), ...run.stderrTail.slice(-10)],
  };
}

const sec = (ms: number | null): string => (ms === null ? 'n/a' : `${(ms / 1000).toFixed(1)}s`);

function table(results: readonly FixtureResult[]): string {
  const header = [
    'fixture',
    'seeded',
    'detected',
    'missed',
    'false pos.',
    'total',
    'first diag.',
    'phases',
  ];
  const rows = results.map((r) => [
    r.fixture,
    String(r.score.seeded),
    `${String(r.score.detected.length)} (${String(Math.round((100 * r.score.detected.length) / Math.max(1, r.score.seeded)))}%)`,
    r.score.missed.length === 0 ? '-' : r.score.missed.join(', '),
    String(r.score.falsePositives.length),
    sec(r.times.totalMs),
    sec(r.times.firstDiagnosticMs),
    Object.entries(r.times.phaseMs)
      .map(([name, ms]) => `${name}=${sec(ms)}`)
      .join(' '),
  ]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row[i]?.length ?? 0)),
  );
  const fmt = (row: readonly string[]): string =>
    row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | ');
  return [fmt(header), widths.map((w) => '-'.repeat(w)).join('-+-'), ...rows.map(fmt)].join('\n');
}

function renderRows(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row[i]?.length ?? 0)),
  );
  const fmt = (row: readonly string[]): string =>
    row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | ');
  return [fmt(header), widths.map((w) => '-'.repeat(w)).join('-+-'), ...rows.map(fmt)].join('\n');
}

function bugTable(results: readonly FixtureResult[]): string {
  const rows = results.flatMap((r) =>
    r.bugs.map((bug) => [
      r.fixture,
      bug.id,
      bug.detected ? 'yes' : 'NO',
      bug.sources.join('+') || '-',
      bug.patchStatus ?? '-',
      bug.critic ?? '-',
      bug.location === null
        ? '-'
        : `${bug.location.ok ? 'ok' : 'WRONG'} (want ${bug.location.expected}, got ${bug.location.found.join(',') || 'none'})`,
    ]),
  );
  return renderRows(['fixture', 'bug', 'detected', 'source', 'patch', 'critic', 'location'], rows);
}

function shareLine(result: FixtureResult): string {
  const { total, bySource, catalogShare } = result.findings;
  const parts = Object.entries(bySource).map(([source, count]) => `${source}=${String(count)}`);
  const share =
    catalogShare === null ? 'n/a' : `${String(Math.round(catalogShare * 100))}% catalog`;
  return `${result.fixture}: ${String(total)} findings (${parts.join(' ') || 'none'}); catalog vs llm: ${share}`;
}

function scenarioTable(outcomes: readonly ScenarioOutcome[]): string {
  return renderRows(
    ['scenario', 'result', 'runs', 'time', 'checks'],
    outcomes.map((o) => [
      o.name,
      o.status.toUpperCase(),
      String(o.runs),
      sec(o.wallMs),
      o.status === 'skipped'
        ? (o.note ?? '')
        : [
            ...o.checks.map((c) => `${c.ok ? 'ok' : 'FAIL'}: ${c.name}`),
            ...(o.note === null ? [] : [`ERROR: ${o.note}`]),
          ].join('; '),
    ]),
  );
}

async function runScenarios(names: readonly string[], llm: LlmConfig | null): Promise<number> {
  const picked = names.includes('all')
    ? SCENARIOS
    : names.map((name) => {
        const found = SCENARIOS.find((scenario) => scenario.name === name);
        if (found === undefined) {
          throw new Error(
            `unknown scenario "${name}"; known: ${SCENARIOS.map((s) => s.name).join(', ')}`,
          );
        }
        return found;
      });
  const outcomes: ScenarioOutcome[] = [];
  const prepared = new Set<string>();
  for (const scenario of picked) {
    const spec = FIXTURES.find((candidate) => candidate.name === scenario.fixture);
    if (spec !== undefined && !prepared.has(spec.name) && !(scenario.needsLlm && llm === null)) {
      prepared.add(spec.name);
      prepareFixture(root, spec);
    }
    console.log(`[eval] scenario ${scenario.name}: ${scenario.description}`);
    const outcome = await runScenario(root, scenario, llm);
    outcomes.push(outcome);
    console.log(`[eval] scenario ${scenario.name}: ${outcome.status}`);
  }
  console.log(`\n${scenarioTable(outcomes)}\n`);
  for (const outcome of outcomes) {
    for (const check of outcome.checks.filter((c) => !c.ok)) {
      console.error(
        `[eval] ${outcome.name} FAILED check "${check.name}": ${check.detail.slice(0, 400)}`,
      );
    }
  }
  return outcomes.some((o) => o.status === 'failed') ? 1 : 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      fixture: { type: 'string', multiple: true },
      'skip-prepare': { type: 'boolean', default: false },
      smoke: { type: 'boolean', default: false },
      scenario: { type: 'string', multiple: true },
      list: { type: 'boolean', default: false },
      planner: { type: 'string' },
      analyzer: { type: 'string' },
    },
  });
  if (values.list) {
    for (const s of SCENARIOS)
      console.log(`${s.name}\t${s.needsLlm ? 'llm' : 'llm-free'}\t${s.description}`);
    return 0;
  }
  const llmArgs = [
    ...(values.planner === undefined ? [] : ['--planner', values.planner]),
    ...(values.analyzer === undefined ? [] : ['--analyzer', values.analyzer]),
  ];
  const llm: LlmConfig | null = llmArgs.length === 0 ? null : { args: llmArgs };
  if (values.scenario !== undefined) {
    if (!existsSync(join(root, 'packages', 'cli', 'dist', 'main.js'))) {
      console.error('The CLI is not built: run `pnpm build` (or `pnpm exec tsc -b`) first.');
      return 1;
    }
    return runScenarios(values.scenario, llm);
  }
  const names = values.fixture ?? FIXTURES.map((spec) => spec.name);
  const specs = names.map((name) => {
    const spec = FIXTURES.find((candidate) => candidate.name === name);
    if (spec === undefined) throw new Error(`unknown fixture "${name}"`);
    return spec;
  });
  if (!existsSync(join(root, 'packages', 'cli', 'dist', 'main.js'))) {
    console.error('The CLI is not built: run `pnpm build` (or `pnpm exec tsc -b`) first.');
    return 1;
  }
  const date = new Date().toISOString().slice(0, 10);
  await mkdir(resultsDir, { recursive: true });
  const results: FixtureResult[] = [];
  for (const spec of specs) {
    if (!values['skip-prepare']) {
      console.log(`[eval] preparing ${spec.name}`);
      prepareFixture(root, spec);
    }
    console.log(`[eval] running ${spec.name}`);
    const result = await evaluate(spec.name, date);
    results.push(result);
    const body = `${JSON.stringify(result, null, 2)}\n`;
    await writeFile(join(resultsDir, `${date}-${spec.name}.json`), body);
    await writeFile(join(resultsDir, `latest-${spec.name}.json`), body);
  }

  console.log(`\n${table(results)}\n`);
  console.log(`${bugTable(results)}\n`);
  for (const r of results) console.log(`[eval] ${shareLine(r)}`);
  console.log('');
  for (const r of results) {
    for (const fp of r.score.falsePositives) {
      console.log(`[eval] ${r.fixture} false positive: ${fp.kind} ${fp.path} (${fp.text})`);
    }
    if (!r.ok) {
      console.error(`[eval] ${r.fixture} run FAILED: ${r.error ?? 'unknown'}`);
      for (const line of r.eventTail) console.error(`  ${line}`);
    }
  }
  const imperfect = results.filter((r) => r.score.missed.length > 0);
  if (imperfect.length > 0) {
    console.warn(
      `[eval] WARNING: detection is below 100% for ${imperfect.map((r) => r.fixture).join(', ')}; v0 reports the numbers and does not gate on them.`,
    );
  }
  return results.every((r) => r.ok) ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
