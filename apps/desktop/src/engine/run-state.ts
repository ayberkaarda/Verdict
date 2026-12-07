import type {
  FindingSummary,
  HealthScore,
  LogLevel,
  OpenApiApprovalRequest,
  PartialReason,
  ProbeAuthorisationRequest,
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

/** Adaptive rounds per mode (SPEC §3.1): Quick none, Standard 2, Deep 5. */
export const ADAPTIVE_ROUNDS: Readonly<Record<RunMode, number>> = {
  quick: 0,
  standard: 2,
  deep: 5,
};

/**
 * One ADAPTING round as the renderer follows it: the request (`adapting`), then the admitted specs
 * running and their failures analysed (`running`), then `done`. The counts come from the
 * engine's round log line; tests are the ones that started during the round.
 */
export interface AdaptiveRound {
  /** 1-based. */
  round: number;
  stage: 'adapting' | 'running' | 'done';
  startedMs: number;
  /** Run-relative end of the round's last phase event. */
  endedMs?: number;
  requested?: number;
  focusAreas?: number;
  accepted?: number;
  duplicates?: number;
  irrelevant?: number;
  testIds: string[];
}

export interface AdaptiveState {
  rounds: AdaptiveRound[];
  /** ADAPTING was skipped before its first round (no planner model). */
  skipped: boolean;
  /** Why ADAPTING stopped, from the engine's log line (`every adaptive round of this mode ran`). */
  stop: string | null;
}

/** An OpenAPI document the run found, by service origin. */
export interface OpenApiDocumentInfo {
  /** Where it was found: a URL path on the origin, or a workspace-relative file. */
  source: string;
  operations: number;
}

export interface OpenApiState {
  documents: Record<string, OpenApiDocumentInfo>;
  /** Approval requests the run is waiting for, oldest first. */
  pending: OpenApiApprovalRequest[];
}

/** A probe authorisation request of the run (SPEC §4.6), with the run-relative time it arrived. */
export interface ProbeRequestEntry {
  request: ProbeAuthorisationRequest;
  receivedMs: number;
}

/**
 * Probe authorisation as the renderer follows it: the origins authorised before the run started
 * (the Dashboard's pre-run dialog) and the requests the run sent for reused services, oldest
 * first. Nothing here is stored by the engine: authorisation covers one run.
 */
export interface ProbeAuthState {
  preAuthorised: string[];
  requests: ProbeRequestEntry[];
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
  /** ADAPTING rounds (Standard and Deep). Absent from records stored before Phase 4. */
  adaptive?: AdaptiveState;
  /** OpenAPI documents and pending approval requests. Absent from older records. */
  openapi?: OpenApiState;
  /** Probe authorisation of this run. Absent from stored records and older ones. */
  probes?: ProbeAuthState;
  /** Run-relative time of the last event; the final duration once the run has finished. */
  lastEventMs: number;
}

export function createRunState(init: {
  runId: string;
  mode: RunMode;
  target: RunTarget;
  startedAt: number;
  /** Origins authorised for probes before the run started (never stored). */
  probeOrigins?: readonly string[] | undefined;
}): RunState {
  const { probeOrigins, ...rest } = init;
  return {
    ...rest,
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
    adaptive: { rounds: [], skipped: false, stop: null },
    openapi: { documents: {}, pending: [] },
    probes: { preAuthorised: [...(probeOrigins ?? [])], requests: [] },
    lastEventMs: 0,
  };
}

const EMPTY_ADAPTIVE: AdaptiveState = { rounds: [], skipped: false, stop: null };
const EMPTY_OPENAPI: OpenApiState = { documents: {}, pending: [] };

/** The run's adaptive rounds, empty for records that predate them. */
export function adaptiveOf(run: RunState): AdaptiveState {
  return run.adaptive ?? EMPTY_ADAPTIVE;
}

/**
 * Whether the run's adaptive rounds are known. A stored run opened from History, or a record from
 * before Phase 4, has no round details; neither has a finished run whose engine reported nothing
 * about ADAPTING (no phase event, stop line or summary).
 */
export function adaptiveKnown(run: RunState): boolean {
  const { adaptive } = run;
  if (adaptive === undefined) {
    return false;
  }
  return (
    run.status === 'running' ||
    adaptive.rounds.length > 0 ||
    adaptive.skipped ||
    adaptive.stop !== null ||
    run.summary?.adaptive !== undefined
  );
}

/** Key prefix of a document found in the workspace (its log line names a file, not an origin). */
const WORKSPACE_DOCUMENT = 'workspace:';

/** The document behind an origin's approval request: found on the origin, else in the workspace. */
export function openapiDocumentFor(
  openapi: OpenApiState,
  origin: string,
): OpenApiDocumentInfo | undefined {
  return (
    openapi.documents[origin] ??
    Object.entries(openapi.documents).find(([key]) => key.startsWith(WORKSPACE_DOCUMENT))?.[1]
  );
}

const EMPTY_PROBES: ProbeAuthState = { preAuthorised: [], requests: [] };

/** The run's probe authorisation state, empty for stored records. */
export function probesOf(run: RunState): ProbeAuthState {
  return run.probes ?? EMPTY_PROBES;
}

/** Records a probe authorisation request; a repeated question for an origin replaces the older. */
function probeLog(probes: ProbeAuthState, event: LogEvent, atMs: number): ProbeAuthState {
  const request = event.probeAuthorisation;
  if (request === undefined) {
    return probes;
  }
  const origin = originKey(request.origin);
  return {
    ...probes,
    requests: [
      ...probes.requests.filter((entry) => originKey(entry.request.origin) !== origin),
      { request, receivedMs: atMs },
    ],
  };
}

/** The run's OpenAPI state, empty for records that predate it. */
export function openapiOf(run: RunState): OpenApiState {
  return run.openapi ?? EMPTY_OPENAPI;
}

const ROUND_LINE =
  /^adaptive round (\d+): requested (\d+) spec\(s\) for (\d+) focus area\(s\); (\d+) accepted, (\d+) duplicate\(s\), (\d+) irrelevant/;
const STOP_LINE = /^adapting (?:ended|skipped|stopped): (.+)$/;
// Up to the last ` with N operation`: a workspace path may contain spaces.
const DOCUMENT_LINE = /^OpenAPI document found at (.+) with (\d+) operation/;
const ANSWERED_LINES = [
  /^no OpenAPI operation of (\S+) was approved/,
  /^\d+ OpenAPI operation\(s\) of (\S+) approved and stored/,
];

/** Strips a trailing slash so origins from different lines compare equal. */
function originKey(origin: string): string {
  return origin.replace(/\/+$/, '');
}

function closeRound(rounds: AdaptiveRound[], endMs?: number): AdaptiveRound[] {
  const last = rounds.at(-1);
  if (last === undefined || last.stage === 'done') {
    return rounds;
  }
  const endedMs = Math.max(last.startedMs, last.endedMs ?? endMs ?? last.startedMs);
  return [...rounds.slice(0, -1), { ...last, stage: 'done', endedMs }];
}

function withLastRound(
  adaptive: AdaptiveState,
  patch: (round: AdaptiveRound) => AdaptiveRound,
): AdaptiveState {
  const last = adaptive.rounds.at(-1);
  if (last === undefined) {
    return adaptive;
  }
  return { ...adaptive, rounds: [...adaptive.rounds.slice(0, -1), patch(last)] };
}

/** Whether an adaptive round is open: its specs' RUNNING and ANALYZING belong to it. */
function openRound(adaptive: AdaptiveState): AdaptiveRound | undefined {
  const last = adaptive.rounds.at(-1);
  return last !== undefined && last.stage !== 'done' ? last : undefined;
}

type PhaseEvent = Extract<RunEvent, { type: 'phase' }>;

/** ADAPTING bookkeeping for a phase event; `true` when the event belongs to an open round. */
function adaptivePhase(adaptive: AdaptiveState, event: PhaseEvent): [AdaptiveState, boolean] {
  if (event.phase === 'adapting') {
    if (event.status === 'skipped') {
      return [adaptive.rounds.length === 0 ? { ...adaptive, skipped: true } : adaptive, false];
    }
    if (event.status === 'started') {
      const rounds = closeRound(adaptive.rounds, event.elapsedMs);
      return [
        {
          ...adaptive,
          rounds: [
            ...rounds,
            {
              round: rounds.length + 1,
              stage: 'adapting',
              startedMs: event.elapsedMs,
              testIds: [],
            },
          ],
        },
        false,
      ];
    }
    return [withLastRound(adaptive, (round) => ({ ...round, endedMs: event.elapsedMs })), false];
  }
  const open = openRound(adaptive);
  if (open === undefined) {
    return [adaptive, false];
  }
  if (event.phase === 'running' || event.phase === 'analyzing') {
    if (event.status === 'skipped') {
      return [adaptive, true];
    }
    return [
      withLastRound(adaptive, (round) => ({
        ...round,
        stage: event.phase === 'running' && event.status === 'started' ? 'running' : round.stage,
        endedMs: event.elapsedMs,
      })),
      true,
    ];
  }
  // Any later phase (scan, report) ends the round.
  return [{ ...adaptive, rounds: closeRound(adaptive.rounds, event.elapsedMs) }, false];
}

type LogEvent = Extract<RunEvent, { type: 'log' }>;

function adaptiveLog(adaptive: AdaptiveState, event: LogEvent): AdaptiveState {
  const round = ROUND_LINE.exec(event.message);
  if (round !== null) {
    const [, index, requested, focus, accepted, duplicates, irrelevant] = round.map(Number);
    return {
      ...adaptive,
      rounds: adaptive.rounds.map((entry) =>
        entry.round === index
          ? {
              ...entry,
              requested: requested ?? 0,
              focusAreas: focus ?? 0,
              accepted: accepted ?? 0,
              duplicates: duplicates ?? 0,
              irrelevant: irrelevant ?? 0,
            }
          : entry,
      ),
    };
  }
  const stop = STOP_LINE.exec(event.message);
  if (stop !== null) {
    // The engine enters ADAPTING before it knows there is anything to ask: a round that never
    // sent a request (nothing to follow up) is not a round.
    const last = adaptive.rounds.at(-1);
    const rounds =
      last !== undefined && last.requested === undefined
        ? adaptive.rounds.slice(0, -1)
        : adaptive.rounds;
    return { ...adaptive, rounds: closeRound(rounds), stop: stop[1] ?? null };
  }
  return adaptive;
}

function openapiLog(openapi: OpenApiState, event: LogEvent): OpenApiState {
  if (event.openapiApproval !== undefined) {
    const request = event.openapiApproval;
    const origin = originKey(request.origin);
    return {
      ...openapi,
      pending: [...openapi.pending.filter((entry) => originKey(entry.origin) !== origin), request],
    };
  }
  const document = DOCUMENT_LINE.exec(event.message);
  if (document !== null) {
    const where = document[1] ?? '';
    let origin = '';
    let source = where;
    if (URL.canParse(where)) {
      const url = new URL(where);
      origin = url.origin;
      source = `${url.pathname}${url.search}`;
    }
    return {
      ...openapi,
      documents: {
        ...openapi.documents,
        [origin === '' ? `${WORKSPACE_DOCUMENT}${where}` : origin]: {
          source,
          operations: Number(document[2] ?? 0),
        },
      },
    };
  }
  for (const line of ANSWERED_LINES) {
    const answered = line.exec(event.message);
    if (answered !== null) {
      const origin = originKey(answered[1] ?? '');
      return {
        ...openapi,
        pending: openapi.pending.filter((entry) => originKey(entry.origin) !== origin),
      };
    }
  }
  return openapi;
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
      const [adaptive, inRound] = adaptivePhase(adaptiveOf(state), event);
      next = { ...next, adaptive };
      if (event.llm !== undefined) {
        next = { ...next, llm: event.llm };
      }
      if (inRound) {
        // An adaptive round's own RUNNING and ANALYZING: the first pass keeps its segments.
        break;
      }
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
    case 'test_started': {
      const round = openRound(adaptiveOf(state));
      if (round !== undefined && !round.testIds.includes(event.testId)) {
        next = {
          ...next,
          adaptive: withLastRound(adaptiveOf(state), (entry) => ({
            ...entry,
            testIds: [...entry.testIds, event.testId],
          })),
        };
      }
      next = {
        ...next,
        tests: upsert(
          state.tests,
          (row) => row.id === event.testId,
          () => ({ id: event.testId, title: event.title, state: 'running' }),
        ),
      };
      break;
    }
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
        adaptive: {
          ...adaptiveOf(state),
          rounds: closeRound(adaptiveOf(state).rounds, summaryDuration(event.summary)),
        },
        // A question still open when the run ended is dropped by the engine.
        openapi: { ...openapiOf(state), pending: [] },
      };
      break;
    case 'log':
      next = {
        ...next,
        adaptive: adaptiveLog(adaptiveOf(state), event),
        openapi: openapiLog(openapiOf(state), event),
        ...(event.probeAuthorisation === undefined
          ? {}
          : { probes: probeLog(probesOf(state), event, atMs) }),
      };
      break;
  }

  const line =
    event.type === 'phase' && event.phase === 'adapting' && event.status !== 'skipped'
      ? adaptingLine(next, event.status)
      : describeEvent(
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

/** "phase adapting · round 1 of 2" for the live log. */
function adaptingLine(
  run: RunState,
  status: 'started' | 'done',
): { level: LogLevel; message: string } {
  const round = adaptiveOf(run).rounds.at(-1)?.round ?? 1;
  const total = Math.max(ADAPTIVE_ROUNDS[run.mode], round);
  return {
    level: 'info',
    message:
      status === 'started'
        ? `phase adapting · round ${String(round)} of ${String(total)}`
        : `round ${String(round)} · request done`,
  };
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
