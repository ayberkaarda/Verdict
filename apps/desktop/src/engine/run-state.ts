import type {
  FindingSummary,
  HealthScore,
  LogLevel,
  PartialReason,
  RunEvent,
  RunLlmInfo,
  RunMode,
  RunOutcome,
  RunPhase,
  RunSummary,
  RunTarget,
  ServiceStatus,
  TestPriority,
  TestResultStatus,
} from './run-events';

/** Live log rows kept per run; older rows are dropped (the log is a window, not the record). */
export const MAX_LOG_ROWS = 2000;

export type PhaseProgress = 'pending' | 'active' | 'done' | 'skipped';

export interface PhaseState {
  status: PhaseProgress;
  /** Run-relative times from the engine's `phase` events. */
  startedMs?: number;
  endedMs?: number;
}

export interface LogRow {
  id: number;
  /** Milliseconds since the run started. */
  atMs: number;
  level: LogLevel;
  message: string;
}

export interface ServiceRow {
  name: string;
  status: ServiceStatus;
  url?: string;
}

export interface PageRow {
  url: string;
  status: number;
  errors: number;
}

/** A test row: `running` until its result arrives. */
export interface TestRow {
  id: string;
  title: string;
  state: 'running' | TestResultStatus;
  priority?: TestPriority;
  durationMs?: number;
  message?: string;
  /** 2 when a failure was retried and passed (flaky). */
  attempts?: number;
  /** A healed locator: `pending` approval ("passed with heal") or a new `revision`. */
  heal?: 'pending' | 'revision';
  /** The stored result, once known; opens its failure bundle. */
  resultId?: string;
}

export interface RunState {
  runId: string;
  mode: RunMode;
  target: RunTarget;
  /** Wall-clock start (epoch ms), taken when the run was accepted. */
  startedAt: number;
  status: 'running' | RunOutcome;
  partial: boolean;
  phases: Partial<Record<RunPhase, PhaseState>>;
  logs: LogRow[];
  nextLogId: number;
  services: ServiceRow[];
  pages: PageRow[];
  tests: TestRow[];
  findings: FindingSummary[];
  score: HealthScore | null;
  summary: RunSummary | null;
  /** The run's LLM roles and call counts, from the `planning` event and the summary. */
  llm: RunLlmInfo | null;
  /** Run-relative time of the last event; the final duration once the run has finished. */
  lastEventMs: number;
}

export function createRunState(init: {
  runId: string;
  mode: RunMode;
  target: RunTarget;
  startedAt: number;
}): RunState {
  return {
    ...init,
    status: 'running',
    partial: false,
    phases: {},
    logs: [],
    nextLogId: 0,
    services: [],
    pages: [],
    tests: [],
    findings: [],
    score: null,
    summary: null,
    llm: null,
    lastEventMs: 0,
  };
}

const pct = (value: number | null): string =>
  value === null ? 'n/a' : String(Math.round(value * 100));

/** The live log line for an event: the log shows the whole event stream (SPEC §10). */
export function describeEvent(
  event: RunEvent,
  /** The test's title, known from its `test_started` event. */
  testTitle?: string,
): { level: LogLevel; message: string } | undefined {
  switch (event.type) {
    case 'log':
      return { level: event.level, message: event.message };
    case 'phase':
      return {
        level: 'info',
        message: `${event.phase.replace('_', ' ')} ${event.status}`,
      };
    case 'service_status':
      return {
        level: event.status === 'failed' ? 'error' : 'info',
        message: `service ${event.service} ${event.status}${event.url === undefined ? '' : ` · ${event.url}`}${event.detail === undefined ? '' : ` · ${event.detail}`}`,
      };
    case 'page_discovered':
      return {
        level: event.errors > 0 || event.status >= 400 ? 'warn' : 'info',
        message: `page ${pathOf(event.url)} ${String(event.status)} · ${String(event.errors)} ${event.errors === 1 ? 'error' : 'errors'}`,
      };
    case 'test_started':
      return { level: 'info', message: `started · ${event.title}` };
    case 'test_finished': {
      const { result } = event;
      const title = testTitle ?? event.testId;
      const tail = result.errorMessage === null ? '' : ` · ${result.errorMessage}`;
      const level: LogLevel =
        result.status === 'failed' || result.status === 'timeout'
          ? 'error'
          : result.status === 'flaky'
            ? 'warn'
            : 'info';
      const word = result.status === 'timeout' ? 'timed out' : result.status;
      return { level, message: `${word} · ${title}${tail}` };
    }
    case 'finding':
      return {
        level: event.finding.severity === 'low' ? 'info' : 'warn',
        message: `finding ${event.finding.severity} · ${event.finding.title}`,
      };
    case 'score_updated':
      return undefined;
    case 'run_finished':
      return {
        level: event.summary.status === 'failed' ? 'error' : 'info',
        message: `run ${event.summary.status}${event.partial ? ' (partial)' : ''} · score ${pct(event.summary.score?.overall ?? null)}`,
      };
  }
}

/** The path of a URL for compact display; the input itself when it does not parse. */
export function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function upsert<T>(rows: T[], match: (row: T) => boolean, next: (prev: T | undefined) => T): T[] {
  const index = rows.findIndex(match);
  if (index === -1) {
    return [...rows, next(undefined)];
  }
  const copy = rows.slice();
  copy[index] = next(rows[index]);
  return copy;
}

type TestFinished = Extract<RunEvent, { type: 'test_finished' }>;

function withResult(tests: TestRow[], event: TestFinished): TestRow[] {
  return upsert(
    tests,
    (row) => row.id === event.testId,
    (prev) => {
      const row: TestRow = {
        id: event.testId,
        title: prev?.title ?? event.result.slug,
        state: event.result.status,
        priority: event.result.priority,
      };
      if (event.result.durationMs !== null) {
        row.durationMs = event.result.durationMs;
      }
      if (event.result.errorMessage !== null) {
        row.message = event.result.errorMessage;
      }
      if (event.result.attempts !== undefined && event.result.attempts > 1) {
        row.attempts = event.result.attempts;
      }
      if (event.result.heal !== undefined) {
        row.heal = event.result.heal;
      }
      return row;
    },
  );
}

/**
 * A test result the engine sent before `run_finished` that arrived after it: corrects that test's
 * row of the finished record and changes nothing else.
 */
export function applyLateResult(state: RunState, event: TestFinished): RunState {
  return { ...state, tests: withResult(state.tests, event) };
}

/**
 * Applies one event to a run. Pure: returns a new state and leaves the input untouched.
 * `atMs` is the run-relative time the event was received, used to stamp the log row.
 */
export function applyRunEvent(state: RunState, event: RunEvent, atMs: number): RunState {
  if (state.status !== 'running') {
    // A finished run is a record: late events do not change it.
    return state;
  }
  let next: RunState = { ...state, lastEventMs: Math.max(state.lastEventMs, atMs) };

  switch (event.type) {
    case 'phase': {
      const prev = state.phases[event.phase];
      const phase: PhaseState =
        event.status === 'started'
          ? { status: 'active', startedMs: event.elapsedMs }
          : event.status === 'done'
            ? {
                status: 'done',
                startedMs: prev?.startedMs ?? event.elapsedMs,
                endedMs: event.elapsedMs,
              }
            : { status: 'skipped' };
      next = { ...next, phases: { ...state.phases, [event.phase]: phase } };
      if (event.llm !== undefined) {
        next = { ...next, llm: event.llm };
      }
      break;
    }
    case 'service_status':
      next = {
        ...next,
        services: upsert(
          state.services,
          (row) => row.name === event.service,
          (prev) => {
            const url = event.url ?? prev?.url;
            return url === undefined
              ? { name: event.service, status: event.status }
              : { name: event.service, status: event.status, url };
          },
        ),
      };
      break;
    case 'page_discovered':
      next = {
        ...next,
        pages: upsert(
          state.pages,
          (row) => row.url === event.url,
          () => ({ url: event.url, status: event.status, errors: event.errors }),
        ),
      };
      break;
    case 'test_started':
      next = {
        ...next,
        tests: upsert(
          state.tests,
          (row) => row.id === event.testId,
          () => ({ id: event.testId, title: event.title, state: 'running' }),
        ),
      };
      break;
    case 'test_finished':
      next = { ...next, tests: withResult(state.tests, event) };
      break;
    case 'finding':
      next = {
        ...next,
        findings: state.findings.some((finding) => finding.id === event.finding.id)
          ? state.findings
          : [...state.findings, event.finding],
      };
      break;
    case 'score_updated':
      next = { ...next, score: event.score };
      break;
    case 'run_finished':
      next = {
        ...next,
        status: event.summary.status,
        partial: event.partial,
        summary: event.summary,
        llm: event.summary.llm ?? next.llm,
        findings: withSummaryFindings(state.findings, event.summary.findings),
        // The start parameters may carry a raw attach URL; the record keeps the display target.
        target: event.summary.target,
        score: event.summary.score ?? next.score,
        lastEventMs: summaryDuration(event.summary),
        // Tests still marked running never got a result: the run ended under them.
        tests: state.tests.map((row) =>
          row.state === 'running' ? { ...row, state: 'skipped' } : row,
        ),
        phases: closeOpenPhases(state.phases, summaryDuration(event.summary)),
      };
      break;
    case 'log':
      break;
  }

  const line = describeEvent(
    event,
    event.type === 'test_finished'
      ? state.tests.find((row) => row.id === event.testId)?.title
      : undefined,
  );
  if (line !== undefined) {
    const row: LogRow = { id: state.nextLogId, atMs, ...line };
    const logs =
      state.logs.length >= MAX_LOG_ROWS
        ? [...state.logs.slice(state.logs.length - MAX_LOG_ROWS + 1), row]
        : [...state.logs, row];
    next = { ...next, logs, nextLogId: state.nextLogId + 1 };
  }
  return next;
}

/** Model calls a run has used so far (calibration and retries included). */
export function llmCallsUsed(llm: RunLlmInfo | null | undefined): number {
  return Object.values(llm?.calls ?? {}).reduce((sum, calls) => sum + calls, 0);
}

/**
 * Why the run's model cannot be used, while the run is live and the user may still choose
 * between continuing without a model and stopping; `null` otherwise.
 */
export function llmFallbackMessage(run: RunState): string | null {
  if (run.status !== 'running' || run.llm?.status !== 'unavailable') {
    return null;
  }
  return run.llm.message ?? 'The model provider cannot be used.';
}

/** The summary's finding list adds locations and fills in findings whose event was missed. */
function withSummaryFindings(
  findings: FindingSummary[],
  listed: readonly FindingSummary[] | undefined,
): FindingSummary[] {
  if (listed === undefined) {
    return findings;
  }
  const byId = new Map(listed.map((finding) => [finding.id, finding]));
  const merged = findings.map((finding) => {
    const entry = byId.get(finding.id);
    return entry === undefined ? finding : { ...finding, ...entry };
  });
  const known = new Set(findings.map((finding) => finding.id));
  return [...merged, ...listed.filter((finding) => !known.has(finding.id))];
}

function closeOpenPhases(
  phases: Partial<Record<RunPhase, PhaseState>>,
  endMs: number,
): Partial<Record<RunPhase, PhaseState>> {
  const closed: Partial<Record<RunPhase, PhaseState>> = {};
  for (const [name, phase] of Object.entries(phases) as [RunPhase, PhaseState][]) {
    closed[name] = phase.status === 'active' ? { ...phase, status: 'done', endedMs: endMs } : phase;
  }
  return closed;
}

/** Test counts by display bucket, for the filter chips and history. */
export interface TestCounts {
  all: number;
  passed: number;
  failed: number;
  flaky: number;
  running: number;
  skipped: number;
}

export function countTests(tests: readonly TestRow[]): TestCounts {
  const counts: TestCounts = { all: 0, passed: 0, failed: 0, flaky: 0, running: 0, skipped: 0 };
  for (const row of tests) {
    counts.all += 1;
    if (row.state === 'timeout' || row.state === 'failed') {
      counts.failed += 1;
    } else {
      counts[row.state] += 1;
    }
  }
  return counts;
}

/** Elapsed run time: live while running, the final duration afterwards. */
export function elapsedMs(run: RunState, now: number): number {
  if (run.status !== 'running') {
    return run.summary === null ? run.lastEventMs : summaryDuration(run.summary);
  }
  return Math.max(run.lastEventMs, now - run.startedAt);
}

export function summaryDuration(summary: RunSummary): number {
  return Math.max(0, summary.finishedAt - summary.startedAt);
}

const PARTIAL_REASON = {
  deadline: 'deadline reached',
  startup: 'app failed to start',
  cancelled: 'cancelled',
  crawl_failed: 'crawl failed',
  crawl_budget: 'crawl budget reached',
  run_budget: 'run budget reached',
} as const satisfies Record<PartialReason, string>;

/** Why a run ended early, in a few words; `undefined` for a complete run. */
export function endReason(run: RunState): string | undefined {
  const summary = run.summary;
  if (summary === null) {
    return undefined;
  }
  if (summary.error !== null) {
    return summary.error;
  }
  if (summary.partialReason !== null) {
    return PARTIAL_REASON[summary.partialReason];
  }
  return summary.partial ? summary.diagnosis[0] : undefined;
}

/** A display name for a run's project: the folder's last segment, or the attach URL's host. */
export function projectNameOf(target: RunTarget): string {
  if (target.kind === 'managed') {
    return folderName(target.projectPath);
  }
  if (target.projectPath !== undefined) {
    return folderName(target.projectPath);
  }
  try {
    return new URL(target.url).host;
  } catch {
    return target.url;
  }
}

export function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part !== '');
  return parts.at(-1) ?? path;
}
