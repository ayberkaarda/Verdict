// RunOrchestrator (SPEC §3.1, §4.6, §4.7): drives one run through
// IDLE → DISCOVERING → STARTING_APP → CRAWLING → PLANNING → GENERATING → RUNNING → ANALYZING →
// [ADAPTING → RUNNING → ANALYZING]* → SCANNING → PROBING → REPORTING → DONE, or ends it as
// CANCELLED / FAILED. Kept specs run first (regression, SPEC §3.4), smoke specs run while the crawl is still
// going, planning starts after the first five pages, and generated specs run as they stream in.
// Every spec gets the flaky retry (SPEC §9.1) and self-heal from its last passing fingerprints
// (SPEC §9.2); failures are analyzed after RUNNING (SPEC §8). Standard and Deep runs then adapt:
// each round asks for follow-up specs from the analysis and runs them (SPEC §4.7), and scan: the
// SAST walk and dependency audit start after DISCOVERING and SCANNING collects them with the
// header rules and LLM verification; Deep runs then probe their in-scope loopback origins
// (PROBING, SPEC §9.7). It enforces the global deadline and the phase sub-budgets,
// threads an AbortSignal through every stage, tears down only the processes it started, and
// redacts every event before it is persisted or fanned out (SPEC §11.1).
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  RunEventSchema,
  type AdaptiveStopReason,
  type AdaptiveSummary,
  RunOptionsSchema,
  TestSpecSchema,
  isDiagnosticEvent,
  type AxeImpact,
  type Finding,
  type FindingSummary,
  type HealthScore,
  type OpenApiApprovalRequest,
  type PartialReason,
  type ProbeAuthorisationRequest,
  type RunEvent,
  type RunLlmInfo,
  type RunMetrics,
  type RunMode,
  type RunOptions,
  type RunOptionsInput,
  type RunOutcome,
  type RunPhase,
  type RunSummary,
  type RegressionSummary,
  type RunTarget,
  type ScannerSummary,
  type ServiceSummary,
  type Severity,
  type TestPriority,
  type TestResultStatus,
  type TestSpec,
  type VisualSummary,
  type WorkspaceTrustStatus,
} from '@verdict/shared';
import { computeHealthScore, type ScorePage } from '../analysis/scorer.js';
import { securityScoreInput } from '../analysis/security-score-input.js';
import {
  bootstrapAuth,
  loginSpecFromTestSpec,
  resolveLoginSpec,
  type AuthBootstrapResult,
  type BootstrapAuthOptions,
  type LoginSpec,
} from '../auth/bootstrap.js';
import type { TestCredentials, TestCredentialSource } from '../auth/credentials.js';
import type { CrawlResult, HealRecord, StepFingerprint } from '../browser/index.js';
import { defaultWorkerCount } from '../browser/pool.js';
import type { DatabaseService } from '../db/database.js';
import { SpecStore, type KeptSpec, type SpecIdentity } from '../memory/index.js';
import { normaliseOrigin, OriginSet } from '../network/origin-set.js';
import {
  declineAll,
  type ConfirmationPort,
  type ConfirmationRequest,
} from '../policy/confirmation.js';
import { PathPolicy } from '../policy/path-policy.js';
import type { PlannedPage } from '../ai/planner.js';
import type { LaunchPlan } from '../project/types.js';
import { ScannerRun } from '../scanner/scanner-run.js';
import type { HeaderPageInput } from '../scanner/types.js';
import type {
  AuthoriseProbes,
  CapturedForm,
  CapturedQueryLink,
  CapturedSessionLink,
  ProbeExchange,
  ProbeSurface,
  ProbeSurfacePage,
} from '../probes/types.js';
import { createRedactor, type Redactor } from '../security/redactor.js';
import { buildVisualFinding, compareWithBaseline } from '../visual/check.js';
import { DEFAULT_VISUAL_VIEWPORT } from '../visual/capture.js';
import { toStatus, WorkspaceTrustStore } from '../trust/trust-store.js';
import { readWorkspaceSecrets } from '../trust/workspace-secrets.js';
import {
  EvidenceWriter,
  SMOKE_ACTION_TIMEOUT_MS,
  SMOKE_TEST_TIMEOUT_MS,
  pageErrorCount,
  runWithRetry,
  type BrowserPool,
  type BrowserStage,
  type CrawledPage,
  type RetriedSpecResult,
  type RunnerFindingDraft,
  type SharedStorageState,
  type SpecResult,
} from './browser-stage.js';
import {
  BUDGETS,
  CANCEL_BUDGET_MS,
  CANCEL_TEARDOWN_LIMIT_MS,
  CRAWL_MAX_DEPTH,
  CRAWL_MAX_PAGES,
  PHASE_BUDGETS,
  PLAN_AFTER_PAGES,
  type PhaseBudgets,
} from './budgets.js';
import {
  ADAPTIVE_MIN_REMAINING_MS,
  ADAPTIVE_STOP_MESSAGES,
  AdaptiveGate,
  adaptiveRequestSize,
  buildAdaptivePlan,
  type AdaptiveFailure,
} from './adaptive.js';
import { FailureAnalysis, pinnedFetchOptions, type AnalysisCandidate } from './failure-analysis.js';
import { LlmFallbackDeclined, LlmRun, type LlmRunHost } from './llm-run.js';
import {
  apiGetOrigin,
  apiResultAsSpecResult,
  isApiGetSpec,
  OpenApiRunStage,
} from './openapi-stage.js';
import {
  acceptsConnection,
  AttachUrlError,
  diagnoseService,
  displayTarget,
  lookupHost,
  parseAttachUrl,
  pinLoopbackHost,
  raceAbort,
  redactBySchema,
  redactDeep,
  routeChecker,
  type AttachTarget,
} from './run-helpers.js';
import {
  normaliseProbeOrigin,
  ProbeOriginError,
  ProbeRun,
  type ProbeFindingDraft,
} from './probe-run.js';
import { RunStore, type EvidenceRecord, type PageRecord, type ResultRecord } from './run-store.js';
import { BlockedIdentities } from './spec-identity.js';
import { webRootsFor } from './web-roots.js';
import type {
  AppStage,
  AuthStage,
  ReachabilityResult,
  RunStages,
  StartedService,
} from './stages.js';

/** Teardown reports this long before the run stops waiting for it. */
const TEARDOWN_REPORT_MARGIN_MS = 200;
/** Least time teardown gets when a cancel arrives with its budget already spent. */
const MIN_TEARDOWN_MS = 500;

/** How long a run whose other work is done still waits for OpenAPI documents (SPEC §9.4). */
const OPENAPI_LOCATE_GRACE_MS = 2_000;

/** One visual capture (navigation plus screenshot) gets at most this long (SPEC §9.5). */
const VISUAL_CAPTURE_TIMEOUT_MS = 15_000;

/** How long a run waits for LLM preparation to stop once the pipeline has ended. */
const LLM_STOP_WAIT_MS = 1_000;

/** ADAPTING stops with this much more than the scan reserve left (SPEC §3.1). */
const SCAN_RESERVE_MARGIN_MS = 2_000;

/** Crawled pages kept for the probe surface (the crawl itself stops at 40). */
const MAX_SURFACE_PAGES = 100;

/** How long each address of a multi-address loopback name gets to accept the pin probe. */
const PIN_PROBE_TIMEOUT_MS = 1_000;

export type RunRefusalCode =
  'workspace_untrusted' | 'non_loopback_refused' | 'invalid_target' | 'node_missing';

/** Why a managed run without Node on the host is refused (SPEC §1.2). */
export const NODE_MISSING_MESSAGE =
  'Node.js was not found on PATH outside the project folder; managed launch needs it. Install Node.js (https://nodejs.org) and a package manager, then check again, or use attach mode';

/** A run that is refused before it starts (nothing is persisted or launched). */
export class RunRefusedError extends Error {
  override readonly name = 'RunRefusedError';
  readonly code: RunRefusalCode;

  constructor(code: RunRefusalCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Interactive decisions a front end may offer. Missing prompts mean "refuse". */
export interface RunPrompts {
  /** Shown for an untrusted or changed folder; `true` records trust (SPEC §4.8). */
  confirmTrust?(status: WorkspaceTrustStatus): Promise<boolean>;
  /** Per-run confirmation of a non-loopback attach origin (SPEC §4.6). */
  confirmNonLoopback?(origin: string): Promise<boolean>;
  /** Reuse of an unidentified listener and highlighted scripts (SPEC §3.4, §4.4). */
  readonly confirm?: ConfirmationPort;
  /**
   * The LLM provider cannot be used: `true` continues LLM-free (Phase 1 behaviour), anything else
   * stops the run (`cancelled`, with the message as its reason). `remainingMs` is the time left
   * before the run's deadline when the question is asked. Without this prompt the run continues
   * LLM-free and reports why.
   */
  confirmLlmFallback?(message: string, remainingMs: number): Promise<boolean>;
  /**
   * The GET operations of an attached or reused service have no stored approval (SPEC §9.4): the
   * approved operation keys (stored for the project and origin), or `null` to call none of them in
   * this run. Asked while the run's other tests keep running; the question is withdrawn when
   * nothing else is left to do. Without this prompt nothing is called and the next run asks again.
   */
  approveOpenApi?(
    request: OpenApiApprovalRequest,
    remainingMs: number,
    context: { readonly runId: string; readonly signal: AbortSignal },
  ): Promise<readonly string[] | null>;
  /**
   * Deep runs: authorises active security probes against one attached or reused loopback origin
   * for this run only (SPEC §4.6). Asked once the OriginSet is final while the tests keep
   * running; only a literal `true` authorises, and a question still open shortly after PROBING
   * starts is withdrawn (`not_answered`). Without this prompt such origins are not probed.
   */
  authoriseProbes?: AuthoriseProbes;
}

export type RunEventListener = (event: RunEvent, seq: number, runId: string) => void;

export interface RunOrchestratorOptions {
  readonly db: DatabaseService;
  /** Evidence goes to `<dataDir>/runs/<runId>/` (SPEC §6). */
  readonly dataDir: string;
  readonly stages: RunStages;
  readonly trust?: WorkspaceTrustStore;
  readonly prompts?: RunPrompts;
  /** Browser contexts; default `max(1, min(cpus - 1, 4))`. */
  readonly workers?: number;
  /** Values masked in addition to the patterns and `.env` values (keys, test credentials). */
  readonly extraSecrets?: readonly string[];
  /** Overrides for tests and tuning. */
  readonly totalMs?: number;
  readonly phaseBudgets?: Partial<PhaseBudgets>;
  readonly now?: () => number;
  /**
   * Node is on the host outside `projectRoot` (SPEC §1.2); a managed run without it is refused
   * with `node_missing`. Attach runs never ask. Without it no check is made.
   */
  readonly hostNode?: (projectRoot: string) => Promise<boolean>;
}

export interface RunHandle {
  readonly runId: string;
  /** Resolves with the final (possibly partial) report; never rejects. */
  readonly done: Promise<RunSummary>;
  cancel(): void;
}

class RunCancelled extends Error {
  override readonly name = 'RunCancelled';
}

class RunDeadline extends Error {
  override readonly name = 'RunDeadline';
}

interface Preflight {
  readonly paths: PathPolicy | undefined;
  readonly attach: AttachTarget | undefined;
  readonly secrets: readonly string[];
  /** `RunOptions.probeOrigins`, normalised and checked loopback (SPEC §4.6). */
  readonly probeOrigins: readonly string[];
  /** `RunOptions.probeDeclined`, normalised and checked loopback (SPEC §4.6). */
  readonly probeDeclined: readonly string[];
  /** `RunOptions.probeOnly`, normalised; absent: no such limit. */
  readonly probeOnly: readonly string[] | undefined;
}

/** Probe origins given at the start, normalised; a malformed or non-loopback one refuses the run. */
function probeOriginList(entries: readonly string[] | undefined): string[] {
  const origins: string[] = [];
  for (const entry of entries ?? []) {
    let origin: string;
    try {
      origin = normaliseProbeOrigin(entry);
    } catch (error) {
      throw new RunRefusedError(
        'invalid_target',
        error instanceof ProbeOriginError ? error.message : message(error),
      );
    }
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

export class RunOrchestrator {
  private readonly options: RunOrchestratorOptions;
  private readonly store: RunStore;
  private readonly trust: WorkspaceTrustStore;
  private readonly listeners = new Set<RunEventListener>();
  private readonly active = new Map<string, RunExecution>();

  constructor(options: RunOrchestratorOptions) {
    this.options = options;
    this.store = new RunStore(options.db);
    this.trust = options.trust ?? new WorkspaceTrustStore(options.db, options.now);
  }

  /** Subscribes to the redacted events of every run. */
  onEvent(listener: RunEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Checks trust and the target, creates the run and starts it in the background. Rejects with
   * {@link RunRefusedError} when the run may not start. `prompts` override the orchestrator's
   * prompts for this run.
   */
  async start(
    input: RunOptionsInput,
    listener?: RunEventListener,
    prompts?: RunPrompts,
  ): Promise<RunHandle> {
    const options = RunOptionsSchema.parse(input);
    const runPrompts: RunPrompts = { ...this.options.prompts, ...prompts };
    const preflight = await this.preflight(options, runPrompts);
    const now = this.options.now ?? Date.now;
    const runId = randomUUID();
    const startedAt = now();
    const projectId = this.projectFor(options.target, preflight, startedAt);
    // Only a redacted target is stored or reported; the navigation URL stays in `preflight`.
    const target = displayTarget(
      options.target,
      createRedactor({ dynamicSecrets: [...preflight.secrets] }),
    );
    this.store.createRun({
      id: runId,
      projectId,
      target,
      mode: options.mode,
      startedAt,
    });
    const fanOut: RunEventListener = (event, seq, id) => {
      listener?.(event, seq, id);
      for (const subscriber of this.listeners) subscriber(event, seq, id);
    };
    const execution = new RunExecution({
      runId,
      projectId,
      startedAt,
      mode: options.mode,
      target,
      preflight,
      prompts: runPrompts,
      store: this.store,
      orchestrator: this.options,
      trust: this.trust,
      emit: fanOut,
      now,
    });
    this.active.set(runId, execution);
    const done = execution.run().finally(() => this.active.delete(runId));
    return {
      runId,
      done,
      cancel: () => {
        execution.cancel();
      },
    };
  }

  /** Cancels a running run; `false` when it is unknown or already finished. */
  cancel(runId: string): boolean {
    const execution = this.active.get(runId);
    return execution?.cancel() ?? false;
  }

  /** Cancels every active run and waits until each has finished (engine shutdown). */
  async cancelAll(): Promise<void> {
    const runs = [...this.active.values()];
    for (const run of runs) run.cancel();
    await Promise.allSettled(runs.map((run) => run.finished));
  }

  private async preflight(options: RunOptions, prompts: RunPrompts): Promise<Preflight> {
    const { target } = options;
    // Probe grants and declines are checked first: a malformed or non-loopback one refuses the run.
    const probeOrigins = probeOriginList(options.probeOrigins);
    const probeDeclined = probeOriginList(options.probeDeclined);
    const probeOnly =
      options.probeOnly === undefined ? undefined : probeOriginList(options.probeOnly);
    const projectPath = target.projectPath;
    let paths: PathPolicy | undefined;
    if (projectPath !== undefined) {
      try {
        paths = await PathPolicy.create(projectPath);
      } catch (error) {
        throw new RunRefusedError(
          'invalid_target',
          `the project folder is not usable: ${message(error)}`,
        );
      }
    }
    const secrets = [
      ...(this.options.extraSecrets ?? []),
      // The root's and every workspace package's `.env*` values (SPEC §11.1).
      ...(paths === undefined ? [] : await readWorkspaceSecrets(paths)),
    ];

    let attach: AttachTarget | undefined;
    if (target.kind === 'managed') {
      if (paths === undefined)
        throw new RunRefusedError('invalid_target', 'missing project folder');
      if (this.options.hostNode !== undefined && !(await this.options.hostNode(paths.root))) {
        throw new RunRefusedError('node_missing', NODE_MISSING_MESSAGE);
      }
      const inspection = await this.trust.inspect(paths);
      if (inspection.state !== 'trusted') {
        if (options.trustWorkspace === true) {
          await this.trust.grant(paths.root);
        } else {
          const redactor = createRedactor({ dynamicSecrets: secrets });
          const status = toStatus(inspection, (text) => redactor.redact(text), null);
          const approved = (await prompts.confirmTrust?.(status)) === true;
          if (!approved) {
            throw new RunRefusedError(
              'workspace_untrusted',
              inspection.state === 'changed'
                ? `the scripts or lockfile of ${paths.root} changed since it was trusted; review and trust it again (--trust-workspace) or use attach mode`
                : `${paths.root} is not a trusted workspace; managed launch runs its code. Trust it (--trust-workspace) or use attach mode`,
            );
          }
          await this.trust.grant(paths.root, {
            scriptsHash: inspection.snapshot.scriptsHash,
            lockfileHash: inspection.snapshot.lockfileHash,
          });
        }
      }
    } else {
      try {
        attach = parseAttachUrl(target.url);
      } catch (error) {
        throw new RunRefusedError(
          'invalid_target',
          error instanceof AttachUrlError ? error.message : message(error),
        );
      }
      if (!attach.loopback) {
        if (options.allowNonLoopback !== true) {
          throw new RunRefusedError(
            'non_loopback_refused',
            `${attach.origin} is not a loopback address; attaching to it needs the explicit non-loopback setting`,
          );
        }
        const confirmed = (await prompts.confirmNonLoopback?.(attach.origin)) === true;
        if (!confirmed) {
          throw new RunRefusedError(
            'non_loopback_refused',
            `attaching to the non-loopback origin ${attach.origin} was not confirmed for this run`,
          );
        }
      }
    }
    return { paths, attach, secrets, probeOrigins, probeDeclined, probeOnly };
  }

  /** The project a run belongs to. Attach runs without a folder are grouped by their origin. */
  private projectFor(target: RunTarget, preflight: Preflight, now: number): string {
    if (preflight.paths !== undefined) {
      const root = preflight.paths.root;
      return this.store.ensureProject(root, basename(root) || root, now).id;
    }
    const origin = preflight.attach?.origin ?? 'unknown';
    return this.store.ensureProject(`attach:${origin}`, origin, now).id;
  }
}

/**
 * The confirmation port handed to the launcher (SPEC §3.4). Reusing an unidentified listener is
 * approved only by an explicit `true` for the `reuse-listener` kind; a front end's general
 * approval (such as the CLI's `--yes`) never covers it. A declined reuse is remembered so the
 * failed service reports why it did not start.
 */
class ReuseConsent implements ConfirmationPort {
  private readonly port: ConfirmationPort;
  private readonly declined = new Map<string, number>();

  constructor(port: ConfirmationPort) {
    this.port = port;
  }

  async confirm(request: ConfirmationRequest): Promise<boolean> {
    // Front ends may be untyped (desktop, MCP): only a literal `true` counts as consent.
    const answer: unknown = await this.port.confirm(request);
    const approved = answer === true;
    if (request.kind === 'reuse-listener') {
      if (approved) this.declined.delete(request.service);
      else this.declined.set(request.service, request.port);
    }
    return approved;
  }

  /** The failure reason of `service`: the declined reuse when there was one. */
  reason(service: string, detail: string | undefined): string | undefined {
    const port = this.declined.get(service);
    if (port === undefined) return detail;
    return `port ${String(port)} is held by an unidentified process; it is not reused without an explicit confirmation (free the port, or confirm reusing it)`;
  }
}

interface ExecutionInit {
  readonly runId: string;
  readonly projectId: string;
  readonly startedAt: number;
  readonly mode: RunMode;
  readonly target: RunTarget;
  readonly preflight: Preflight;
  readonly prompts: RunPrompts;
  readonly store: RunStore;
  readonly orchestrator: RunOrchestratorOptions;
  readonly trust: WorkspaceTrustStore;
  readonly emit: RunEventListener;
  readonly now: () => number;
}

interface TrackedResult {
  readonly priority: TestPriority;
  readonly status: TestResultStatus;
}

interface QueuedSpec {
  readonly spec: TestSpec;
  settled: boolean;
  /** A kept spec runs its current revision as stored (SPEC §3.4). */
  readonly kept?: { readonly revisionId: string };
  /** The login's state, for a spec that requires authentication. */
  storageState?: SharedStorageState;
  /**
   * Attempt 1's failure, kept as soon as that attempt completes (SPEC §9.1): a retry the run
   * interrupts records it instead of a skipped result.
   */
  firstFailure?: { readonly result: RetriedSpecResult; readonly baseUrl: string };
}

/** The one login of a run: not tried yet, in progress, done, or not possible (with why). */
type AuthState =
  | { readonly status: 'idle' }
  | { readonly status: 'pending' }
  | { readonly status: 'ok'; readonly storageState: SharedStorageState }
  | { readonly status: 'skip'; readonly reason: string };

const NO_CREDENTIALS = 'requires authentication; no test credentials are configured';

/** One run: its state, signals and event stream. */
class RunExecution {
  readonly finished: Promise<void>;
  private resolveFinished!: () => void;

  private readonly init: ExecutionInit;
  private readonly budgets: PhaseBudgets;
  private readonly totalMs: number;
  private readonly workers: number;
  private readonly cancelController = new AbortController();
  private readonly deadlineController = new AbortController();
  /** Aborted with an unexpected error of the LLM part that ends the run as failed. */
  private readonly failController = new AbortController();
  private readonly work: AbortSignal;
  private deadlineTimer: NodeJS.Timeout | undefined;
  private cancelledAt: number | undefined;
  /** Why the run was stopped from inside (a declined LLM fallback); null for a user cancel. */
  private cancelReason: string | null = null;

  private redactor: Redactor;
  private secrets: string[];
  private seq = 0;
  private phase: RunPhase = 'idle';
  private readonly phaseStarted = new Map<RunPhase, number>();
  private readonly phaseMs: Partial<Record<RunPhase, number>> = {};
  private firstDiagnosticMs: number | null = null;

  private readonly origins = new OriginSet();
  private app: AppStage | undefined;
  private pool: BrowserPool | undefined;
  private readonly services = new Map<string, ServiceSummary>();
  private readonly pages: {
    readonly id: string;
    readonly page: PageRecord;
    readonly errors: number;
  }[] = [];
  private readonly results: TrackedResult[] = [];
  private readonly slugs = new Set<string>();
  /** Kept specs: they go to the first free worker (SPEC §3.4). */
  private readonly keptQueue: QueuedSpec[] = [];
  private readonly smokeQueue: QueuedSpec[] = [];
  /** Generated specs; they go to the next free worker before smoke work. */
  private readonly llmQueue: QueuedSpec[] = [];
  /** Generated specs a non-overlapped stream registered, waiting for its end. */
  private readonly deferred: QueuedSpec[] = [];
  /** Specs that require authentication, waiting for the login. */
  private readonly authWaiting: QueuedSpec[] = [];
  /** Kept `api_get` specs waiting until the OpenAPI documents of this run are known. */
  private readonly apiWaiting: QueuedSpec[] = [];
  /** OpenAPI smoke of this run (SPEC §9.4); undefined until the crawl starts. */
  private openapi: OpenApiRunStage | undefined;
  /** Visual regression counts (SPEC §9.5); undefined when no kept page was checked. */
  private visual: { -readonly [K in keyof VisualSummary]: VisualSummary[K] } | undefined;
  private readonly inFlight = new Set<QueuedSpec>();
  /** Tests accepted under the run's one cap, smoke and generated together. */
  private acceptedTests = 0;
  /** Generated specs accepted and executed, counted apart from smoke work (SPEC §3.5). */
  private acceptedSpecs = 0;
  private executedSpecs = 0;
  private auth: AuthState = { status: 'idle' };
  private credentials: Promise<TestCredentials | null> | undefined;
  /** The login a generated `auth` spec describes, used when none was given. */
  private generatedLogin: LoginSpec | null = null;
  private cacheHits = 0;
  private cacheMisses = 0;
  private runningEntered = false;
  private partialReason: PartialReason | null = null;
  /** Work was cut short (crawl failure, a sub-budget, a service not ready); see `diagnosis`. */
  private incomplete = false;
  /** Set when the terminal outcome is committed; a cancel after this has nothing to stop. */
  private committed = false;
  private readonly diagnosis: string[] = [];
  private score: HealthScore | null = null;
  private launchPlan: LaunchPlan | null = null;
  /** Where the crawl started; the logged-in crawl for the probes starts there too. */
  private entryUrl: string | undefined;
  /** Loopback attach host names pinned to their verified address for the browser. */
  private hostPins: Readonly<Record<string, string>> | undefined;
  /** The LLM part of the run; undefined for LLM-free runs. */
  private readonly llm: LlmRun | undefined;
  /**
   * The scanner part (SPEC §4.7); undefined for Standard and Deep runs without a scanner stage.
   * Quick runs have one that reports `not_run` (`quick_mode`).
   */
  private readonly scanner: ScannerRun | undefined;
  /** Crawled pages with their captured document headers (redacted), for the header rules. */
  private readonly headerPages: HeaderPageInput[] = [];
  /**
   * The probe part (SPEC §9.7); undefined for Deep runs without a probe stage. Quick and Standard
   * runs have one that reports `not_run` (`mode`).
   */
  private readonly probes: ProbeRun | undefined;
  /** What the crawl captured for the probes (redacted); filled only when probes run. */
  private readonly surface: {
    readonly pages: ProbeSurfacePage[];
    readonly forms: CapturedForm[];
    readonly queryLinks: CapturedQueryLink[];
    readonly sessionLinks: CapturedSessionLink[];
  } = { pages: [], forms: [], queryLinks: [], sessionLinks: [] };
  private projectName: string | null = null;
  private routes: readonly string[] = [];
  /** Crawled pages as the planner sees them (redacted). */
  private readonly plannedPages: PlannedPage[] = [];
  /** Requested and final URLs of crawled pages: where generated `goto` steps may go. */
  private readonly pageUrls: string[] = [];
  private frameworks: readonly string[] = [];
  /** Non-loopback upstreams of planned services' dev-server proxies, by service name. */
  private proxyUpstreams: Readonly<Record<string, readonly string[]>> = {};
  /** Regression memory: kept specs, revisions, fingerprints and pending heals (SPEC §6). */
  private readonly specStore: SpecStore;
  /** Kept specs of the project, for the generator and validator (SPEC §3.4). */
  private keptIdentities: readonly SpecIdentity[] = [];
  /** Identities of the project's kept and retired specs, refused to new specs. */
  private readonly blockedIdentities = new BlockedIdentities();
  /** Failed results waiting for ANALYZING. */
  private readonly candidates: AnalysisCandidate[] = [];
  /** Every spec admitted in this run, any origin: ADAPTING must not repeat one (SPEC §4.7). */
  private readonly runSpecs: Pick<TestSpec, 'slug' | 'title' | 'steps' | 'origin'>[] = [];
  /** Failed results of the run, the first focus areas of ADAPTING. */
  private readonly failures: AdaptiveFailure[] = [];
  /** Where the run's specs execute, kept for the ADAPTING rounds. */
  private execution: { readonly baseUrl: string; readonly evidence: EvidenceWriter } | undefined;
  /** ADAPTING counts; undefined for modes without adaptive rounds. */
  private adaptive: { -readonly [K in keyof AdaptiveSummary]: AdaptiveSummary[K] } | undefined;
  private readonly findings: FindingSummary[] = [];
  private readonly regression: { -readonly [K in keyof RegressionSummary]: number } = {
    kept: 0,
    healsPending: 0,
    healsApplied: 0,
    locatorUpdates: 0,
    retired: 0,
    flaky: 0,
  };

  constructor(init: ExecutionInit) {
    this.init = init;
    this.finished = new Promise((resolve) => {
      this.resolveFinished = resolve;
    });
    const options = init.orchestrator;
    this.budgets = { ...PHASE_BUDGETS[init.mode], ...options.phaseBudgets };
    this.totalMs = options.totalMs ?? BUDGETS[init.mode].totalMs;
    this.workers = Math.max(1, options.workers ?? defaultWorkerCount(availableParallelism()));
    this.work = AbortSignal.any([
      this.cancelController.signal,
      this.deadlineController.signal,
      this.failController.signal,
    ]);
    this.secrets = [...init.preflight.secrets];
    this.redactor = createRedactor({ dynamicSecrets: this.secrets });
    this.specStore = new SpecStore(options.db, { now: init.now });
    const llmStage = options.stages.llm;
    this.llm = llmStage === undefined ? undefined : new LlmRun(llmStage, this.llmHost());
    const scannerStage = options.stages.scanner;
    const scans = BUDGETS[init.mode].sast;
    this.scanner =
      scans && scannerStage === undefined ? undefined : this.createScanner(scans, scannerStage);
    const probeStage = options.stages.probes;
    const probes = BUDGETS[init.mode].securityProbes;
    this.probes =
      probes && probeStage === undefined ? undefined : this.createProbeRun(probes, probeStage);
  }

  private createProbeRun(enabled: boolean, stage: RunStages['probes']): ProbeRun {
    const authorise = this.init.prompts.authoriseProbes;
    return new ProbeRun({
      runId: this.init.runId,
      mode: this.init.mode,
      enabled,
      stage,
      work: this.work,
      preAuthorised: this.init.preflight.probeOrigins,
      preDeclined: this.init.preflight.probeDeclined,
      ...(this.init.preflight.probeOnly === undefined
        ? {}
        : { only: this.init.preflight.probeOnly }),
      ...(authorise === undefined
        ? {}
        : {
            authorise: async (request, remainingMs, context) => {
              // Front ends may be untyped: only a literal `true` authorises.
              const answer: unknown = await authorise(request, remainingMs, context);
              return answer === true;
            },
          }),
      redactor: () => this.redactor,
      remainingMs: () => this.remainingMs(),
      log: (level, text, request) => {
        this.log(level, text, undefined, request);
      },
      report: (draft, exchanges) => this.reportProbeFinding(draft, exchanges),
      pinHost: (hostname, ports) => {
        const { stages } = this.init.orchestrator;
        const resolve = (host: string): Promise<readonly string[]> =>
          stages.resolveHost === undefined ? lookupHost(host) : stages.resolveHost(host);
        // The address that accepts every in-scope port of the name is pinned.
        const accepts = async (address: string): Promise<boolean> => {
          for (const port of ports) {
            if (!(await acceptsConnection(address, port, PIN_PROBE_TIMEOUT_MS))) return false;
          }
          return true;
        };
        return raceAbort(pinLoopbackHost(hostname, resolve, accepts), this.work);
      },
    });
  }

  private createScanner(enabled: boolean, stage: RunStages['scanner']): ScannerRun {
    return new ScannerRun({
      runId: this.init.runId,
      mode: this.init.mode,
      enabled,
      stage,
      trust: this.init.trust,
      work: this.work,
      redactor: () => this.redactor,
      addSecrets: (values) => {
        this.addSecrets(values);
      },
      log: (level, text) => {
        this.log(level, text);
      },
      report: (finding, location) => {
        this.reportFinding(finding, location);
      },
      // Verification has no reserved calls: it uses what ADAPTING left (SPEC §3.2).
      availability: async () =>
        this.llm === undefined ? 'no_model' : await this.llm.analysisAvailability(0),
      verify: async (input) => (this.llm === undefined ? null : await this.llm.verify(input, 0)),
      pageIdFor: (url) => this.pages.find(({ page }) => page.url === url)?.id,
    });
  }

  private llmHost(): LlmRunHost {
    const prompts = this.init.prompts;
    return {
      runId: this.init.runId,
      mode: this.init.mode,
      budgets: this.budgets,
      work: this.work,
      redactor: () => this.redactor,
      addSecret: (secret) => {
        this.addSecrets([secret]);
      },
      emit: (event) => {
        this.emit(event);
      },
      log: (level, text) => {
        this.log(level, text);
      },
      enterPhase: (phase, llm) => {
        this.enterPhase(phase, llm);
      },
      donePhase: (phase, llm) => {
        this.donePhase(phase, llm);
      },
      skipPhase: (phase, llm) => {
        this.skipPhase(phase, llm);
      },
      remainingMs: () => this.remainingMs(),
      recordAiRun: (row) => {
        this.safely(() => {
          this.init.store.insertAiRun(row);
        });
      },
      ...(prompts.confirmLlmFallback === undefined
        ? {}
        : {
            confirmFallback: async (text: string) =>
              (await prompts.confirmLlmFallback?.(text, this.remainingMs())) === true,
          }),
    };
  }

  /** Cancels the run with a reason the summary reports as its `error`. */
  private stopWithReason(reason: string): void {
    if (this.committed || this.cancelController.signal.aborted) return;
    this.cancelReason = this.redactor.redact(reason);
    this.log('warn', this.cancelReason);
    this.cancel();
  }

  /** Returns `false` when the run has already finished or was already cancelled. */
  cancel(): boolean {
    // Decided now: until the outcome is committed, a cancel always ends the run as cancelled.
    if (this.committed || this.cancelController.signal.aborted) return false;
    this.cancelledAt = this.init.now();
    this.cancelController.abort(new RunCancelled('cancelled'));
    return true;
  }

  async run(): Promise<RunSummary> {
    const workMs = Math.max(0, this.totalMs - this.budgets.reportMs);
    this.deadlineTimer = setTimeout(() => {
      this.deadlineController.abort(new RunDeadline('deadline'));
    }, workMs);
    let error: unknown;
    try {
      await this.pipeline();
    } catch (caught) {
      error = caught;
    } finally {
      clearTimeout(this.deadlineTimer);
    }
    try {
      return await this.finish(error);
    } catch (finishError) {
      return this.finishFallback(finishError);
    } finally {
      this.resolveFinished();
    }
  }

  /**
   * The report itself failed (for example an event that did not validate). The run row must not
   * stay active: it is closed as failed and a minimal summary is returned.
   */
  private finishFallback(error: unknown): RunSummary {
    this.committed = true;
    const finishedAt = this.init.now();
    const summary: RunSummary = {
      runId: this.init.runId,
      status: 'failed',
      partial: true,
      partialReason: this.partialReason,
      mode: this.init.mode,
      target: this.init.target,
      origins: [...this.origins.list()],
      lastPhase: this.phase,
      startedAt: this.init.startedAt,
      finishedAt,
      services: [],
      pages: [],
      tests: this.testCounts(),
      score: null,
      diagnosis: [],
      error: this.redactor.redact(`the report could not be written: ${message(error)}`),
      metrics: this.metrics(finishedAt),
    };
    this.safely(() => {
      this.init.store.setPhase(this.init.runId, 'failed');
      this.init.store.finishRun(this.init.runId, {
        status: 'failed',
        phase: 'failed',
        finishedAt,
        partial: true,
        score: null,
        metrics: summary.metrics,
      });
    });
    return summary;
  }

  // ---------------------------------------------------------------- pipeline

  private async pipeline(): Promise<void> {
    const { preflight, target } = this.init;
    const paths = preflight.paths;
    // Calibration or warm-up runs in parallel with discovery (SPEC §3.5).
    this.llm?.start();

    if (paths !== undefined) {
      await this.discover(paths);
    } else {
      this.skipPhase('discovering');
    }
    this.work.throwIfAborted();
    // SAST and the dependency audit run in the background while the app starts and is crawled.
    this.scanner?.startBackground(paths ?? null);

    let entryUrl: string | undefined;
    if (target.kind === 'managed' && paths !== undefined) {
      entryUrl = await this.startApp(paths);
    } else {
      this.skipPhase('starting_app');
      entryUrl = await this.checkAttach();
    }
    this.init.store.setOrigins(this.init.runId, this.origins.list(), entryUrl);
    if (entryUrl !== undefined) {
      // The OriginSet is final: attached and reused origins are asked about now, while the tests
      // run, so the answer can arrive before PROBING.
      this.probeOriginsFinal();
      this.entryUrl = entryUrl;
      this.work.throwIfAborted();
      await this.crawlAndRun(entryUrl);
      await this.checkVisual();
      await this.analyzeFailures();
      await this.adaptRounds();
    }
    // SCANNING runs even when the app did not start: SAST and the audit need no app.
    await this.scan(entryUrl !== undefined);
    await this.probe(entryUrl !== undefined);
  }

  // ---------------------------------------------------------------- probing

  /** Hands the final OriginSet to the probe part, each origin by how the run reached it. */
  private probeOriginsFinal(): void {
    const probes = this.probes;
    if (probes === undefined) return;
    const attached: string[] = [];
    const managed: string[] = [];
    const reused: string[] = [];
    const proxied: { origin: string; upstreams: readonly string[] }[] = [];
    const attach = this.init.preflight.attach;
    if (attach !== undefined) {
      const origin = normaliseOrigin(attach.origin);
      if (this.origins.has(origin)) attached.push(origin);
    }
    for (const service of this.services.values()) {
      if (service.url === null) continue;
      let origin: string;
      try {
        origin = normaliseOrigin(service.url);
      } catch {
        continue;
      }
      if (!this.origins.has(origin) || attached.includes(origin)) continue;
      const upstreams = this.proxyUpstreams[service.name];
      if (upstreams !== undefined && upstreams.length > 0) proxied.push({ origin, upstreams });
      // Only a service this run launched from the trusted workspace is probed without asking.
      if (this.init.target.kind === 'managed' && service.status === 'up') {
        if (!managed.includes(origin)) managed.push(origin);
      } else if (service.status === 'reused' && !reused.includes(origin)) {
        reused.push(origin);
      }
    }
    probes.originsFinal({
      runOrigins: [...this.origins.list()],
      managed,
      attached,
      reused,
      proxied,
      hostPins: this.hostPins ?? {},
      // PROBING starts at the latest when only the scan and probe reserves are left.
      answerByMs: Math.max(
        0,
        this.remainingMs() - this.budgets.scanReserveMs - this.budgets.probeReserveMs,
      ),
    });
  }

  /**
   * PROBING (SPEC §9.7): Deep runs only, after SCANNING. The probes run within the probe
   * sub-budget against the in-scope loopback origins, with their own login (never the tests'
   * stored state); the browser pool stays open until they end. Quick and Standard runs and Deep
   * runs without a probe stage have no PROBING phase.
   */
  private async probe(appStarted: boolean): Promise<void> {
    const probes = this.probes;
    if (probes?.active !== true) return;
    this.work.throwIfAborted();
    // Every decision is final before PROBING is announced: a managed listener the run no longer
    // owns is asked about like a reused service, open questions get their grace, and whatever is
    // still open is withdrawn. An answer after the phase event is not accepted.
    const app = this.app;
    await probes.prepare({
      appStarted,
      ...(app?.ownsListener === undefined
        ? {}
        : {
            ownsListener: (origin: string) => app.ownsListener?.(origin) ?? Promise.resolve(false),
          }),
    });
    this.work.throwIfAborted();
    const started = this.init.now();
    this.enterPhase('probing');
    const auth = this.init.orchestrator.stages.auth;
    const baseUrl = this.execution?.baseUrl;
    const loginSpec =
      baseUrl === undefined
        ? null
        : auth?.loginSpec === undefined
          ? this.generatedLogin
          : resolveLoginSpec(auth.loginSpec, baseUrl);
    let credentials: TestCredentialSource | null = null;
    let hasCredentials = false;
    if (auth !== undefined && loginSpec !== null && appStarted) {
      // The values join the redactor here; the probe browser loads them itself.
      hasCredentials = (await raceAbort(this.loadCredentials(auth), this.work)) !== null;
      if (hasCredentials) {
        credentials = {
          load: () => this.loadCredentials(auth),
          ...(auth.credentials.persistence === undefined
            ? {}
            : { persistence: auth.credentials.persistence }),
        };
      }
    }
    // Logout controls and links to the user's own records appear only after login: the app is
    // crawled once more, logged in, for them (same limits, nothing filled in or submitted).
    if (auth !== undefined && loginSpec !== null && hasCredentials && probes.hasEligible()) {
      await this.captureAuthenticatedSurface(
        auth,
        loginSpec,
        Math.min(this.budgets.crawlMs, Math.floor(this.budgets.probeMs / 3)),
      );
    }
    const surface: ProbeSurface = {
      origins: [...this.origins.list()],
      pages: [...this.surface.pages],
      forms: [...this.surface.forms],
      queryLinks: [...this.surface.queryLinks],
      sessionLinks: [...this.surface.sessionLinks],
      routes: [...this.routes],
      loginSpec,
      hasCredentials,
    };
    await probes.probe({
      surface,
      appStarted,
      phaseMs: Math.max(
        0,
        Math.min(this.budgets.probeMs - (this.init.now() - started), this.remainingMs()),
      ),
      loginSpec,
      credentials,
      // The pool is closed only at teardown, after PROBING.
      pool: this.pool ?? null,
    });
    this.score = this.computeScore();
    this.emit({ type: 'score_updated', score: this.score });
    this.donePhase('probing');
  }

  /**
   * Persists a probe finding's redacted exchanges as `http_response` evidence owned by the
   * finding, points its observations at them, then emits and stores the finding.
   */
  private reportProbeFinding(
    draft: ProbeFindingDraft,
    exchanges: readonly ProbeExchange[],
  ): readonly string[] {
    let ids: string[] = [];
    this.safely(() => {
      ids = this.init.store.insertEvidence(
        this.init.runId,
        'finding',
        draft.finding.id,
        exchanges.map((exchange) => ({
          kind: 'http_response',
          pathOrJson: JSON.stringify(redactDeep(exchange, this.redactor)),
        })),
      );
    });
    const observations = draft.observations.flatMap((observation) => {
      const evidenceIds = [
        ...new Set(observation.exchanges.flatMap((index) => ids[index] ?? [])),
      ].slice(0, 5);
      return evidenceIds.length === 0 ? [] : [{ text: observation.text, evidenceIds }];
    });
    this.reportFinding({ ...draft.finding, observations }, draft.location);
    return ids;
  }

  /** Keeps what the crawl captured of a page for the probes (already redacted). */
  private captureProbeSurface(page: CrawledPage, authenticated = false): void {
    if (this.probes?.active !== true) return;
    const { surface } = this;
    if (surface.pages.length >= MAX_SURFACE_PAGES) return;
    surface.pages.push({ url: page.url, status: page.status, title: page.title, authenticated });
    surface.forms.push(...(page.forms ?? []));
    surface.queryLinks.push(...(page.queryLinks ?? []));
    surface.sessionLinks.push(...(page.sessionLinks ?? []));
  }

  /**
   * Crawls the app logged in (the tests' login, or one made now), within `budgetMs`, and keeps
   * only what the probes need of each page: its forms (input names, never values), query links
   * and the session-ending links the crawl does not follow. The pages are not recorded or tested.
   */
  private async captureAuthenticatedSurface(
    stage: AuthStage,
    loginSpec: LoginSpec,
    budgetMs: number,
  ): Promise<void> {
    const pool = this.pool;
    const execution = this.execution;
    const entryUrl = this.entryUrl;
    if (pool === undefined || execution === undefined || entryUrl === undefined) return;
    const signal = this.phaseSignal(budgetMs);
    let state = this.auth.status === 'ok' ? this.auth.storageState : undefined;
    if (state === undefined) {
      const outcome = await this.login(stage, pool, loginSpec, signal, 'the security probes');
      if (outcome.status !== 'ok') return;
      state = outcome.storageState;
    }
    let pages = 0;
    try {
      await raceAbort(
        this.init.orchestrator.stages.browser.crawl(pool, {
          startUrl: entryUrl,
          originSet: this.origins,
          maxDepth: CRAWL_MAX_DEPTH,
          maxPages: CRAWL_MAX_PAGES,
          evidence: execution.evidence.scope('probe-surface'),
          redactor: this.redactor,
          signal,
          storageState: state,
          captureSurface: true,
          onPage: (page) => {
            pages += 1;
            this.captureProbeSurface(redactDeep(page, this.redactor), true);
          },
        }),
        signal,
      );
    } catch (error) {
      if (this.work.aborted) throw error;
      if (!signal.aborted) {
        this.log('warn', `the logged-in crawl for the security probes failed: ${message(error)}`);
      }
    }
    this.log('info', `${String(pages)} logged-in page(s) crawled for the security probes`);
  }

  // ---------------------------------------------------------------- scanning

  /**
   * SCANNING (SPEC §4.7): waits for the background SAST walk and audit within the scan
   * sub-budget, runs the header rules over the crawled pages, verifies low-confidence candidates
   * with the calls ADAPTING left, reports the findings and recomputes the score. Quick runs and
   * runs without a scanner stage have no SCANNING phase.
   */
  private async scan(appStarted: boolean): Promise<void> {
    const scanner = this.scanner;
    if (scanner?.active !== true) return;
    this.work.throwIfAborted();
    this.enterPhase('scanning');
    await scanner.scan({
      pages: [...this.headerPages],
      appStarted,
      phaseMs: Math.min(this.budgets.scanMs, this.remainingMs()),
    });
    this.score = this.computeScore();
    this.emit({ type: 'score_updated', score: this.score });
    this.donePhase('scanning', this.llm?.info());
  }

  private async discover(paths: PathPolicy): Promise<void> {
    this.enterPhase('discovering');
    const signal = this.phaseSignal(this.budgets.discoverMs);
    try {
      const result = await raceAbort(
        this.init.orchestrator.stages.discover({ paths, signal }),
        signal,
      );
      this.addSecrets(result.dynamicSecrets);
      this.launchPlan = result.launchPlan;
      this.projectName = result.projectName;
      this.routes = result.routes;
      this.frameworks = result.frameworks ?? [];
      this.proxyUpstreams = result.proxyUpstreams ?? {};
      if (result.cacheHit) this.cacheHits += 1;
      else this.cacheMisses += 1;
      this.init.store.updateProject(this.init.projectId, {
        lastRunAt: this.init.now(),
        ...(result.launchPlan === null ? {} : { launchPlan: result.launchPlan }),
      });
      this.log(
        'info',
        `discovered ${String(result.routes.length)} route(s)${result.cacheHit ? ' (cached analysis)' : ''}`,
      );
    } catch (error) {
      if (this.work.aborted) throw error;
      this.log(
        'warn',
        signal.aborted
          ? `discovery did not finish within ${seconds(this.budgets.discoverMs)}; continuing without it`
          : `discovery failed: ${message(error)}`,
      );
    }
    this.donePhase('discovering');
  }

  /** Starts the services; returns the crawl entry URL, or undefined after a startup diagnosis. */
  private async startApp(paths: PathPolicy): Promise<string | undefined> {
    this.enterPhase('starting_app');
    const plan = this.launchPlan;
    if (plan === null) {
      this.diagnosis.push('no launch plan: no package.json with a dev or start script was found');
      this.partialReason = 'startup';
      this.donePhase('starting_app');
      return undefined;
    }
    const signal = this.phaseSignal(this.budgets.startMs);
    const reuse = new ReuseConsent(this.init.prompts.confirm ?? declineAll);
    const app = this.init.orchestrator.stages.createApp({
      plan,
      paths,
      trust: this.init.trust,
      confirm: reuse,
      redactor: this.redactor,
      onStatus: (update) => {
        const detail =
          update.status === 'failed' ? reuse.reason(update.service, update.detail) : update.detail;
        this.recordService(update.service, update.status, update.url, detail);
        this.emit({
          type: 'service_status',
          service: update.service,
          status: update.status,
          ...(update.url === undefined ? {} : { url: update.url }),
          ...(detail === undefined ? {} : { detail }),
        });
      },
      timeoutMs: Math.min(this.budgets.startMs, this.remainingMs()),
    });
    this.app = app;

    let launched: readonly StartedService[] | undefined;
    try {
      launched = await raceAbort(app.launch(signal), signal);
    } catch (error) {
      if (this.work.aborted) throw error;
      this.diagnosis.push(
        signal.aborted
          ? `startup did not finish within ${seconds(this.budgets.startMs)}`
          : `startup failed: ${message(error)}`,
      );
    }
    // Each service settles on its own: at a cutoff, the ready ones are used and the pending
    // ones keep the stderr they wrote so far.
    const started = launched ?? this.pendingServices(app, plan);
    for (const service of started) {
      const summary = this.services.get(service.name);
      const pending = service.status === 'starting';
      const error = pending
        ? `did not become ready within ${seconds(this.budgets.startMs)}`
        : service.status === 'failed'
          ? reuse.reason(service.name, service.error)
          : service.error;
      this.services.set(service.name, {
        name: service.name,
        status: service.status,
        url: service.origin ?? summary?.url ?? null,
        detail: error === undefined ? (summary?.detail ?? null) : this.redactor.redact(error),
        stderrTail: service.stderrTail.map((line) => this.redactor.redact(line)),
      });
      if (service.status === 'failed' || pending) {
        if (pending) this.incomplete = true;
        this.diagnosis.push(
          this.redactor.redact(diagnoseService(service.name, error, service.stderrTail)),
        );
      }
    }
    const up = started.filter(
      (service) => service.status !== 'failed' && service.origin !== undefined,
    );
    for (const service of up) if (service.origin !== undefined) this.origins.add(service.origin);
    const entry =
      up.find((service) => service.name === plan.entryService) ??
      up.find((service) => service.servesHtml) ??
      up[0];
    this.donePhase('starting_app');
    if (entry?.origin === undefined) {
      this.partialReason = 'startup';
      if (this.diagnosis.length === 0) this.diagnosis.push('no service became ready');
      this.log('error', `the app did not start: ${this.diagnosis.join('; ')}`);
      return undefined;
    }
    return new URL('/', entry.origin).href;
  }

  /** The services as they stand at a startup cutoff (from the stage, else from their events). */
  private pendingServices(app: AppStage, plan: LaunchPlan): readonly StartedService[] {
    if (app.services !== undefined) return app.services();
    return plan.services.map((planned) => {
      const known = this.services.get(planned.name);
      const status = known?.status ?? 'starting';
      return {
        name: planned.name,
        status,
        origin: status === 'up' || status === 'reused' ? (known?.url ?? undefined) : undefined,
        servesHtml: planned.servesHtml,
        error: status === 'failed' ? (known?.detail ?? undefined) : undefined,
        stderrTail: known?.stderrTail ?? [],
      };
    });
  }

  /** Attach mode: the app must answer before it is crawled. */
  private async checkAttach(): Promise<string | undefined> {
    const attach = this.init.preflight.attach;
    if (attach === undefined) return undefined;
    this.origins.add(attach.origin);
    if (attach.loopback) {
      const hostname = new URL(attach.origin).hostname;
      const { stages } = this.init.orchestrator;
      const resolve = (host: string): Promise<readonly string[]> =>
        stages.resolveHost === undefined ? lookupHost(host) : stages.resolveHost(host);
      const { port, protocol } = new URL(attach.origin);
      const attachPort = port === '' ? (protocol === 'https:' ? 443 : 80) : Number(port);
      const accepts = (address: string): Promise<boolean> =>
        acceptsConnection(address, attachPort, PIN_PROBE_TIMEOUT_MS);
      const pin = await raceAbort(pinLoopbackHost(hostname, resolve, accepts), this.work);
      if (pin.kind === 'refused') {
        const detail = `${hostname} resolves to a non-loopback address (${pin.addresses.join(', ')})`;
        this.recordService('app', 'failed', attach.origin, detail);
        this.emit({
          type: 'service_status',
          service: 'app',
          status: 'failed',
          url: attach.origin,
          detail,
        });
        this.partialReason = 'startup';
        this.diagnosis.push(`the attached app at ${attach.origin} was not crawled: ${detail}`);
        return undefined;
      }
      if (pin.kind === 'pinned') this.hostPins = { [pin.host]: pin.address };
    }
    const signal = this.phaseSignal(this.budgets.startMs);
    const reach = await raceAbort(
      this.init.orchestrator.stages.checkReachable(
        attach.url,
        attach.origin,
        attach.loopback,
        signal,
      ),
      signal,
    ).catch((error: unknown): ReachabilityResult => {
      if (this.work.aborted) throw error;
      return { ok: false, error: message(error) };
    });
    const detail = reach.ok
      ? undefined
      : (reach.error ?? `answered with HTTP ${String(reach.status ?? 0)}`);
    const status = reach.ok ? 'reused' : 'failed';
    this.recordService('app', status, attach.origin, detail);
    this.emit({
      type: 'service_status',
      service: 'app',
      status,
      url: attach.origin,
      ...(detail === undefined ? {} : { detail }),
    });
    if (!reach.ok) {
      this.partialReason = 'startup';
      this.diagnosis.push(
        `the attached app at ${attach.origin} is not reachable: ${detail ?? 'unknown error'}`,
      );
      return undefined;
    }
    return attach.url;
  }

  private async crawlAndRun(entryUrl: string): Promise<void> {
    const { browser, auth } = this.init.orchestrator.stages;
    const evidence = (await EvidenceWriter.open(this.init.orchestrator.dataDir)).scope(
      'runs',
      this.init.runId,
    );
    this.enterPhase('crawling');
    // Test credentials join the redactor before anything (a planner prompt included) is sent.
    if (auth !== undefined) await raceAbort(this.loadCredentials(auth), this.work);
    const llm = this.llm;
    // The execution window is the Phase 1 run budget. It grows by the plan and generate
    // sub-budgets only once the LLM stage is ready (never when it is disabled or cannot be used),
    // and goes back to the Phase 1 window when the LLM produced nothing to run.
    const window = new RunWindow(this.budgets.runMs, this.work);
    try {
      await this.crawlAndRunWithin(entryUrl, browser, evidence, llm, window);
    } finally {
      window.close();
    }
  }

  private async crawlAndRunWithin(
    entryUrl: string,
    browser: BrowserStage,
    evidence: EvidenceWriter,
    llm: LlmRun | undefined,
    window: RunWindow,
  ): Promise<void> {
    const runSignal = window.signal;
    const crawlSignal = AbortSignal.any([runSignal, AbortSignal.timeout(this.budgets.crawlMs)]);
    const pool = await raceAbort(
      Promise.resolve(
        browser.createBrowserPool({
          workers: this.workers,
          headless: true,
          signal: this.work,
          ...(this.hostPins === undefined ? {} : { hostPins: this.hostPins }),
        }),
      ),
      this.work,
    );
    this.pool = pool;
    const baseUrl = new URL(entryUrl).origin;
    this.execution = { baseUrl, evidence };
    const openapi = this.createOpenApiStage(baseUrl);
    this.openapi = openapi;
    const maxTests = BUDGETS[this.init.mode].maxTests;
    let capLogged = false;
    let lifecycleLogged = false;

    let wake: (() => void) | undefined;
    const notify = (): void => {
      wake?.();
    };
    let llmDone = llm === undefined;
    /** The LLM stage resolved to disabled or unavailable: no generated spec will come. */
    let llmOff = llm === undefined;
    // While generation may still deliver specs, smoke work leaves one worker free for them.
    const reserving = (): boolean => this.workers >= 2 && !llmDone && !llmOff;
    const smokeInFlight = (): number =>
      [...this.inFlight].filter((item) => item.spec.origin !== 'llm').length;
    const next = (): QueuedSpec | undefined => {
      const kept = this.keptQueue.shift();
      if (kept !== undefined) return kept;
      const generated = this.llmQueue.shift();
      if (generated !== undefined) return generated;
      const limit = reserving() ? this.workers - 1 : this.workers;
      return smokeInFlight() < limit ? this.smokeQueue.shift() : undefined;
    };
    const pump = (): void => {
      while (this.inFlight.size < this.workers && !runSignal.aborted) {
        const item = next();
        if (item === undefined) break;
        this.inFlight.add(item);
        void this.executeSpec(pool, item, baseUrl, evidence, runSignal).finally(() => {
          this.inFlight.delete(item);
          pump();
          notify();
        });
      }
    };

    /**
     * One test cap for the run, smoke and generated specs together (SPEC §3.1). A new spec (any
     * but a kept one scheduled for regression) is not admitted under the identity, slug or
     * normalised steps, of a kept or retired spec of the project (SPEC §3.4): a retired spec does
     * not run again until it is reactivated, and a kept one runs only as itself.
     */
    const admit = (spec: TestSpec, kept = false): boolean => {
      if (this.slugs.has(spec.slug)) return false;
      if (!kept && this.isBlockedIdentity(spec)) {
        if (!lifecycleLogged) {
          lifecycleLogged = true;
          this.log(
            'info',
            'a spec matching a kept or retired spec of the project is not admitted as a new spec',
          );
        }
        return false;
      }
      if (this.acceptedTests >= maxTests) {
        if (!capLogged) {
          capLogged = true;
          this.log(
            'info',
            `test cap of ${String(maxTests)} reached; further pages are crawled but not tested`,
          );
        }
        return false;
      }
      this.slugs.add(spec.slug);
      this.acceptedTests += 1;
      this.runSpecs.push(specIdentity(spec));
      return true;
    };

    // Specs that require authentication wait for the one login; the others queue at once.
    const resolveAuth = (): void => {
      if (this.authWaiting.length === 0) return;
      const state = this.auth;
      if (state.status === 'pending') return;
      if (state.status === 'ok') {
        for (const item of this.authWaiting.splice(0)) {
          item.storageState = state.storageState;
          this.llmQueue.push(item);
        }
        pump();
        notify();
        return;
      }
      if (state.status === 'skip') {
        for (const item of this.authWaiting.splice(0)) this.skipItem(item, state.reason);
        notify();
        return;
      }
      const stage = this.init.orchestrator.stages.auth;
      if (stage === undefined) {
        this.auth = { status: 'skip', reason: NO_CREDENTIALS };
        resolveAuth();
        return;
      }
      const login =
        stage.loginSpec === undefined
          ? this.generatedLogin
          : resolveLoginSpec(stage.loginSpec, baseUrl);
      if (login === null) {
        // A generated login spec may still arrive.
        if (!llmDone) return;
        this.auth = {
          status: 'skip',
          reason:
            'requires authentication; no login page is known (give one with --login-spec, or let the planner find the login form)',
        };
        resolveAuth();
        return;
      }
      this.auth = { status: 'pending' };
      void this.login(stage, pool, login, runSignal).then((outcome) => {
        this.auth = outcome;
        resolveAuth();
      });
    };
    let undecidedOrigins: Set<string> | undefined;
    const route = (item: QueuedSpec): void => {
      if (isApiGetSpec(item.spec)) {
        const origin = apiGetOrigin(item.spec);
        if (origin !== null && (undecidedOrigins === undefined || undecidedOrigins.has(origin))) {
          this.apiWaiting.push(item);
          return;
        }
      }
      if (item.spec.requiresAuth) {
        this.authWaiting.push(item);
        resolveAuth();
        return;
      }
      if (item.kept !== undefined) this.keptQueue.push(item);
      else (item.spec.origin === 'llm' ? this.llmQueue : this.smokeQueue).push(item);
      pump();
    };

    // Regression first: the kept specs of the project run before any new spec (SPEC §3.4) and
    // take their share of the one test cap.
    for (const kept of this.loadKeptSpecs()) {
      if (!admit(kept.spec, true)) continue;
      this.regression.kept += 1;
      if (isApiGetSpec(kept.spec)) openapi.admitted();
      route({ spec: kept.spec, settled: false, kept: { revisionId: kept.revisionId } });
    }

    // OpenAPI smoke runs beside the crawl: documents are located at once, origins without a
    // stored approval wait for an answer while the other tests keep running (SPEC §9.4).
    const approvals = new AbortController();
    const locating = new AbortController();
    let markLocated: () => void = () => undefined;
    const located = new Promise<void>((resolve) => {
      markLocated = resolve;
    });
    const releaseKept = (): void => {
      if (runSignal.aborted) return;
      for (const item of this.apiWaiting.splice(0)) route(item);
      notify();
    };
    const openapiTask = openapi
      .prepare({
        locateSignal: AbortSignal.any([
          runSignal,
          locating.signal,
          AbortSignal.timeout(this.budgets.openapiMs),
        ]),
        runSignal,
        approvalSignal: AbortSignal.any([runSignal, approvals.signal]),
        located: (origins) => {
          undecidedOrigins = new Set(origins);
          markLocated();
          releaseKept();
        },
        decided: (origin) => {
          undecidedOrigins?.delete(origin);
          releaseKept();
        },
        onCandidates: (candidates) => {
          if (this.work.aborted || runSignal.aborted) return;
          for (const candidate of candidates) {
            if (!admit(candidate.spec)) continue;
            openapi.admitted();
            route({ spec: candidate.spec, settled: false });
          }
          pump();
          notify();
        },
      })
      .catch((error: unknown) => {
        if (!runSignal.aborted) this.log('warn', `OpenAPI smoke failed: ${message(error)}`);
      })
      .finally(() => {
        undecidedOrigins = new Set();
        markLocated();
        releaseKept();
      });

    if (llm !== undefined) {
      void llm.ready().then((ready) => {
        if (!ready) llmOff = true;
        else if (!llmDone) {
          window.set(this.budgets.runMs + this.budgets.planMs + this.budgets.generateMs);
        }
        pump();
        notify();
      });
    }

    // PLANNING starts after the first five pages or when the crawl ends, while crawling goes on.
    let llmTask: Promise<void> | undefined;
    const startPlanning = (): void => {
      if (llm === undefined || llmTask !== undefined || this.work.aborted) return;
      llmTask = llm
        .planAndGenerate({
          context: (maxTests) => ({
            mode: this.init.mode,
            maxTests,
            projectName: this.projectName,
            routes: this.routes,
            pages: [...this.plannedPages],
          }),
          validatorInput: () => ({ routes: this.routes, pageUrls: [...this.pageUrls] }),
          runSignal,
          room: () => Math.max(0, maxTests - this.acceptedTests),
          existingSpecs: () => this.keptIdentities,
          enqueue: (spec, deferred) => {
            if (this.work.aborted || runSignal.aborted || !admit(spec)) return false;
            this.acceptedSpecs += 1;
            const login =
              this.generatedLogin === null ? loginSpecFromTestSpec(spec, baseUrl) : null;
            if (login !== null) this.generatedLogin = login;
            const item: QueuedSpec = { spec, settled: false };
            if (deferred) this.deferred.push(item);
            else route(item);
            if (login !== null) resolveAuth();
            return true;
          },
          release: () => {
            for (const item of this.deferred.splice(0)) route(item);
          },
        })
        .catch((error: unknown) => {
          // A stopped run reports its own reason.
          if (this.work.aborted) return;
          if (error instanceof LlmFallbackDeclined) {
            // The user chose to stop rather than continue without a model.
            this.stopWithReason(`stopped instead of continuing without a model: ${error.message}`);
            return;
          }
          this.failController.abort(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          llmDone = true;
          if (!this.work.aborted) {
            for (const item of this.deferred.splice(0)) route(item);
          }
          // Nothing generated to run: the extended window would only feed slow smoke work.
          if (this.acceptedSpecs === 0) window.set(this.budgets.runMs);
          resolveAuth();
          pump();
          notify();
        });
    };

    const seenUrls = new Set<string>();
    const onPage = (page: CrawledPage): void => {
      if (this.work.aborted || seenUrls.has(page.url)) return;
      seenUrls.add(page.url);
      this.recordPage(page);
      let specs: TestSpec[];
      try {
        specs = browser.buildSmokeSpecs([page]);
      } catch (error) {
        this.log('warn', `no smoke spec for ${page.url}: ${message(error)}`);
        return;
      }
      for (const spec of specs) {
        if (admit(spec)) route({ spec, settled: false });
      }
      pump();
      if (this.pages.length >= PLAN_AFTER_PAGES) startPlanning();
    };

    try {
      const result = await raceAbort(
        browser.crawl(pool, {
          startUrl: entryUrl,
          originSet: this.origins,
          maxDepth: CRAWL_MAX_DEPTH,
          maxPages: CRAWL_MAX_PAGES,
          evidence,
          redactor: this.redactor,
          signal: crawlSignal,
          onPage,
          // Forms and query links are captured only when the run probes.
          ...(this.probes?.active === true ? { captureSurface: true } : {}),
        }),
        crawlSignal,
      );
      for (const page of result.pages) onPage(page);
      if (result.cancelled && !this.work.aborted) this.crawlCutOff(runSignal);
      else if (!result.cancelled) this.retireGoneRoutes(result);
    } catch (error) {
      if (this.work.aborted) {
        locating.abort();
        approvals.abort();
        this.skipQueued('run stopped');
        throw error;
      }
      if (crawlSignal.aborted) {
        this.crawlCutOff(runSignal);
      } else {
        const text = this.redactor.redact(`crawl failed: ${message(error)}`);
        this.incomplete = true;
        this.partialReason ??= 'crawl_failed';
        this.diagnosis.push(text);
        this.log('warn', text);
      }
    }
    startPlanning();
    this.donePhase('crawling');

    // Specs keep running until generation has ended and nothing is queued or waiting, or the run
    // budget ends.
    const stopped = new Promise<void>((resolve) => {
      if (runSignal.aborted) resolve();
      runSignal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
    });
    const pending = (): boolean =>
      this.keptQueue.length > 0 ||
      this.smokeQueue.length > 0 ||
      this.llmQueue.length > 0 ||
      this.deferred.length > 0 ||
      this.authWaiting.length > 0 ||
      this.inFlight.size > 0 ||
      !llmDone;
    const drain = async (): Promise<void> => {
      while (!runSignal.aborted && pending()) {
        await Promise.race([
          stopped,
          new Promise<void>((resolve) => {
            wake = resolve;
          }),
        ]);
        wake = undefined;
      }
    };
    await drain();
    // Nothing else is left. Locating OpenAPI documents gets a short grace (an unreachable origin
    // must not hold the run), then a question still open is withdrawn: nothing is called for that
    // origin and the next run asks again. An answer that arrived just before still runs.
    if (!runSignal.aborted) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        located,
        stopped,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, OPENAPI_LOCATE_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    locating.abort();
    if (!runSignal.aborted) {
      // Give a just-settled answer time to release its specs before withdrawing open questions.
      await Promise.race([nextTurn(), stopped]);
      await drain();
    }
    approvals.abort();
    await raceAbort(openapiTask, runSignal).catch(() => undefined);
    await drain();
    if (runSignal.aborted) {
      const skipped = this.skipQueued(this.work.aborted ? 'run stopped' : 'run budget exhausted');
      if (!this.work.aborted) {
        const text = `tests stopped at the ${seconds(window.budgetMs)} run budget; ${String(skipped)} accepted test(s) skipped`;
        this.incomplete = true;
        this.partialReason ??= 'run_budget';
        this.diagnosis.push(text);
        this.log('warn', text);
      }
    }
    // Generation stops with the run budget; wait for it to settle before reporting.
    if (llmTask !== undefined) await llmTask;
    if (this.runningEntered) this.donePhase('running');
    this.work.throwIfAborted();
  }

  /** Loads the test credentials once; they join the redactor as soon as they are loaded. */
  private loadCredentials(stage: AuthStage): Promise<TestCredentials | null> {
    this.credentials ??= stage.credentials.load().then(
      (credentials) => {
        if (credentials !== null) this.addSecrets([credentials.username, credentials.password]);
        return credentials;
      },
      () => null,
    );
    return this.credentials;
  }

  /** Where a persisted storage state goes; removed at teardown. */
  private authDir(): string {
    return join(this.init.orchestrator.dataDir, 'runs', this.init.runId, 'auth');
  }

  /** Logs in once for the specs that require authentication (SPEC §3.3). Never throws. */
  private async login(
    stage: AuthStage,
    pool: BrowserPool,
    loginSpec: LoginSpec,
    signal: AbortSignal,
    purpose = 'the tests that require authentication',
  ): Promise<AuthState> {
    const credentials: TestCredentialSource = {
      load: () => this.loadCredentials(stage),
      ...(stage.credentials.persistence === undefined
        ? {}
        : { persistence: stage.credentials.persistence }),
    };
    const options: BootstrapAuthOptions = {
      loginSpec,
      originSet: this.origins,
      credentials,
      storageStatePath: join(this.authDir(), 'storage-state.json'),
      signal,
      redact: (text) => this.redactor.redact(text),
    };
    let result: AuthBootstrapResult;
    try {
      result =
        stage.bootstrap === undefined
          ? await bootstrapAuth(pool, options)
          : await stage.bootstrap(pool, options);
    } catch (error) {
      result = { status: 'failed', message: message(error) };
    }
    if (result.status === 'ok') {
      this.log('info', `logged in once for ${purpose}`);
      return { status: 'ok', storageState: result.storageState };
    }
    if (result.status === 'skipped') return { status: 'skip', reason: NO_CREDENTIALS };
    const reason = this.redactor.redact(`requires authentication; login failed: ${result.message}`);
    this.log('warn', reason);
    return { status: 'skip', reason };
  }

  private async executeSpec(
    pool: BrowserPool,
    item: QueuedSpec,
    baseUrl: string,
    evidence: EvidenceWriter,
    signal: AbortSignal,
  ): Promise<void> {
    const { spec } = item;
    if (!this.runningEntered) {
      this.runningEntered = true;
      this.enterPhase('running');
    }
    if (isApiGetSpec(spec)) {
      await this.executeApiSpec(item, baseUrl, signal);
      return;
    }
    const revisionId = this.revisionFor(item);
    // Self-heal starts from the last passing fingerprints of this revision (SPEC §9.2).
    const healFingerprints = this.healFingerprints(spec, revisionId);
    // `test_started` means the spec holds a browser context, not that it waits for one.
    let started = false;
    const start = (): void => {
      if (started || item.settled) return;
      started = true;
      this.emit({ type: 'test_started', testId: spec.slug, title: spec.title });
    };
    let result: RetriedSpecResult | undefined;
    let failure: string | undefined;
    try {
      result = await raceAbort(
        runWithRetry(
          this.init.orchestrator.stages.browser,
          onContext(pool, start),
          spec,
          {
            baseUrl,
            originSet: this.origins,
            evidence,
            redactor: this.redactor,
            signal,
            actionTimeoutMs: SMOKE_ACTION_TIMEOUT_MS,
            testTimeoutMs: SMOKE_TEST_TIMEOUT_MS,
            ...(item.storageState === undefined ? {} : { storageState: item.storageState }),
            ...(healFingerprints.length === 0 ? {} : { healFingerprints }),
          },
          {
            onFirstAttempt: (first) => {
              const kept = interruptedRetry(first);
              if (kept !== null) item.firstFailure = { result: kept, baseUrl };
            },
          },
        ),
        signal,
      );
    } catch (error) {
      failure = signal.aborted ? 'stopped before it finished' : message(error);
    }
    if (item.settled) return;
    start();
    item.settled = true;
    if (result === undefined) {
      // A retry the run stopped (or that threw) never replaces attempt 1's failure.
      if (item.firstFailure !== undefined) {
        this.recordRun(item, revisionId, item.firstFailure.result, item.firstFailure.baseUrl);
        return;
      }
      this.recordResult(
        item,
        revisionId,
        emptyResult(signal.aborted ? 'skipped' : 'failed', failure ?? null),
        [],
      );
      return;
    }
    this.recordRun(item, revisionId, result, baseUrl);
  }

  /**
   * One `api_get` spec (SPEC §9.4): no browser context; the runner re-checks its origin and the
   * current approval first and skips it with the reason when either is missing.
   */
  private async executeApiSpec(
    item: QueuedSpec,
    baseUrl: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { spec } = item;
    const revisionId = this.revisionFor(item);
    this.emit({ type: 'test_started', testId: spec.slug, title: spec.title });
    const openapi = this.openapi;
    let outcome: Awaited<ReturnType<OpenApiRunStage['run']>> | undefined;
    let retry: Awaited<ReturnType<OpenApiRunStage['run']>> | undefined;
    let retried = false;
    let failure: string | undefined;
    if (openapi === undefined) {
      failure = 'no OpenAPI document is available in this run';
    } else {
      try {
        outcome = await raceAbort(openapi.run(spec, signal), signal);
        const first = interruptedRetry(apiResultAsSpecResult(outcome));
        if (first !== null && !item.settled && !signal.aborted) {
          item.firstFailure = { result: first, baseUrl: outcome.origin ?? baseUrl };
          retried = true;
          retry = await raceAbort(openapi.run(spec, signal), signal);
        }
      } catch (error) {
        failure = signal.aborted ? 'stopped before it finished' : message(error);
      }
    }
    if (item.settled) return;
    item.settled = true;
    if (outcome === undefined || outcome.cancelled) {
      const skipped = outcome?.cancelled === true || signal.aborted;
      this.recordResult(
        item,
        revisionId,
        emptyResult(
          skipped || openapi === undefined ? 'skipped' : 'failed',
          failure ?? 'stopped before it finished',
        ),
        [],
      );
      return;
    }
    if (outcome.status === 'skipped') {
      this.recordResult(
        item,
        revisionId,
        {
          ...emptyResult('skipped', outcome.errorMessage),
          actionHistory: outcome.actionHistory,
        },
        [],
      );
      return;
    }
    const first = apiResultAsSpecResult(outcome);
    const second = retry === undefined ? undefined : apiResultAsSpecResult(retry);
    const finishedRetry =
      second === undefined || second.cancelled || second.status === 'skipped' ? undefined : second;
    const final = finishedRetry ?? first;
    this.recordRun(
      item,
      revisionId,
      {
        ...final,
        status: finishedRetry?.status === 'passed' ? 'flaky' : final.status,
        attempts: retried ? 2 : 1,
        attemptResults: second === undefined ? [first] : [first, second],
        durationMs: first.durationMs + (second?.durationMs ?? 0),
        actionHistory: [...first.actionHistory, ...(second?.actionHistory ?? [])],
        runnerFinding: null,
      },
      outcome.origin ?? baseUrl,
    );
  }

  /** The OpenAPI stage of this run, over its origins, services and stored approvals. */
  private createOpenApiStage(baseUrl: string): OpenApiRunStage {
    const managed = new Set<string>();
    const serviceOrigins: string[] = [];
    const plannedApi = this.launchPlan?.services.find((service) => !service.servesHtml);
    let apiOrigin: string | null = null;
    for (const [name, service] of this.services) {
      if (service.url === null || (service.status !== 'up' && service.status !== 'reused')) {
        continue;
      }
      let origin: string;
      try {
        origin = normaliseOrigin(service.url);
      } catch {
        continue;
      }
      if (!this.origins.has(origin)) continue;
      serviceOrigins.push(origin);
      // Only a service this run launched from the trusted workspace runs every eligible GET.
      if (this.init.target.kind === 'managed' && service.status === 'up') managed.add(origin);
      if (plannedApi?.name === name) apiOrigin = origin;
    }
    serviceOrigins.push(baseUrl);
    const prompts = this.init.prompts;
    return new OpenApiRunStage({
      db: this.init.orchestrator.db,
      projectId: this.init.projectId,
      origins: this.origins,
      paths: this.init.preflight.paths,
      loopbackOnly: this.init.preflight.attach?.loopback ?? true,
      fetch: pinnedFetchOptions(this.hostPins),
      managedOrigins: managed,
      serviceOrigins,
      workspaceOrigin: plannedApi === undefined ? baseUrl : apiOrigin,
      redact: (text) => this.redactor.redact(text),
      log: (level, text, approval) => {
        this.log(level, text, approval);
      },
      ...(prompts.approveOpenApi === undefined
        ? {}
        : {
            approve: async (request: OpenApiApprovalRequest, signal: AbortSignal) => {
              const answer: unknown = await prompts.approveOpenApi?.(request, this.remainingMs(), {
                runId: this.init.runId,
                signal,
              });
              // Front ends may be untyped: only a list of strings is an answer.
              return Array.isArray(answer) &&
                answer.every((entry): entry is string => typeof entry === 'string')
                ? answer
                : null;
            },
          }),
      now: this.init.now,
    });
  }

  /** Records a spec's (possibly retried) run with its evidence. */
  private recordRun(
    item: QueuedSpec,
    revisionId: string,
    result: RetriedSpecResult,
    baseUrl: string,
  ): void {
    this.recordResult(
      item,
      revisionId,
      {
        status: result.status,
        durationMs: result.durationMs,
        failedStepIndex: result.failedStepIndex,
        errorMessage: result.errorMessage,
        actionHistory: result.actionHistory,
      },
      result.evidence.map(({ kind, path }) => ({ kind, pathOrJson: path })),
      { result, baseUrl },
    );
  }

  /** The revision a queued spec executes: a kept spec's current one, or the upserted spec's. */
  private revisionFor(item: QueuedSpec): string {
    if (item.kept !== undefined) return item.kept.revisionId;
    return this.init.store.recordSpec(
      this.init.projectId,
      redactBySchema(TestSpecSchema, item.spec, this.redactor),
      this.init.runId,
      this.init.now(),
    );
  }

  /** The last passing fingerprint of every locator step of the revision (SPEC §9.2). */
  private healFingerprints(spec: TestSpec, revisionId: string): StepFingerprint[] {
    const out: StepFingerprint[] = [];
    try {
      spec.steps.forEach((step, stepIndex) => {
        if (!('target' in step)) return;
        const fingerprint = this.specStore.fingerprintFor(revisionId, stepIndex);
        if (fingerprint !== null) out.push({ stepIndex, fingerprint });
      });
    } catch {
      // No history to heal from; the spec runs as written.
    }
    return out;
  }

  /** Whether `spec`, as it would be stored, has the identity of a kept or retired spec. */
  private isBlockedIdentity(spec: TestSpec): boolean {
    try {
      const stored = redactBySchema(TestSpecSchema, spec, this.redactor);
      return this.blockedIdentities.has(stored.slug, stored.steps);
    } catch {
      return this.blockedIdentities.has(spec.slug, spec.steps);
    }
  }

  /** Kept specs of the project in scheduling order; never throws (SPEC §3.4). */
  private loadKeptSpecs(): KeptSpec[] {
    try {
      for (const stored of this.init.store.lifecycleSpecs(this.init.projectId)) {
        this.blockedIdentities.add(stored.slug, stored.spec.steps);
      }
    } catch (error) {
      this.log('warn', `spec lifecycle states could not be loaded: ${message(error)}`);
    }
    try {
      const kept = this.specStore.keptSpecsFor(this.init.projectId);
      this.keptIdentities = kept.map(({ spec }) => ({
        slug: spec.slug,
        title: spec.title,
        steps: spec.steps,
      }));
      if (kept.length > 0) {
        this.log('info', `${String(kept.length)} kept spec(s) run first as regression tests`);
      }
      return kept;
    } catch (error) {
      this.log('warn', `kept specs could not be loaded: ${message(error)}`);
      return [];
    }
  }

  /**
   * Retires specs whose `goto` path no longer matches a discovered route or a crawled page
   * (SPEC §3.4). Only after a complete crawl of a project whose routes were discovered: a crawl
   * that left links unvisited at its page limit, reached its depth limit or failed to load a page
   * may have missed a route that still exists, so nothing is retired after it.
   */
  private retireGoneRoutes(crawl: CrawlResult): void {
    if (this.routes.length === 0) return;
    const incomplete =
      crawl.skippedByLimit > 0
        ? 'it left links unvisited at its page limit'
        : crawl.pages.some((page) => page.depth >= CRAWL_MAX_DEPTH)
          ? 'it reached its depth limit'
          : crawl.pages.some((page) => page.navigationError !== null)
            ? 'a page failed to load'
            : null;
    if (incomplete !== null) {
      this.log(
        'info',
        `no spec retired for a vanished route: the crawl is incomplete (${incomplete})`,
      );
      return;
    }
    try {
      const changes = this.specStore.retireMissingRoutes(
        this.init.projectId,
        routeChecker(this.routes, this.pageUrls),
        this.init.runId,
      );
      if (changes.length > 0) {
        this.regression.retired += changes.length;
        this.log('info', `${String(changes.length)} spec(s) retired: their route is gone`);
      }
    } catch (error) {
      this.log('warn', `retiring specs of vanished routes failed: ${message(error)}`);
    }
  }

  /** The crawl stopped at its own sub-budget or at the run budget: the report is partial. */
  private crawlCutOff(runSignal: AbortSignal): void {
    const budget = runSignal.aborted ? this.budgets.runMs : this.budgets.crawlMs;
    const text = `crawl stopped at its ${seconds(budget)} budget after ${String(this.pages.length)} page(s)`;
    this.incomplete = true;
    this.partialReason ??= runSignal.aborted ? 'run_budget' : 'crawl_budget';
    this.diagnosis.push(text);
    this.log('warn', text);
  }

  /**
   * Queued, waiting and in-flight specs that will not finish are recorded as skipped (SPEC §3.5).
   * Returns how many were skipped.
   */
  private skipQueued(reason: string): number {
    const pending = [
      ...this.keptQueue.splice(0),
      ...this.smokeQueue.splice(0),
      ...this.llmQueue.splice(0),
      ...this.deferred.splice(0),
      ...this.authWaiting.splice(0),
      ...this.apiWaiting.splice(0),
      ...this.inFlight,
    ];
    let skipped = 0;
    for (const item of pending) {
      if (this.skipItem(item, reason)) skipped += 1;
    }
    return skipped;
  }

  /**
   * Records one spec that does not run (or finish) as skipped; `false` when it already has a
   * result. A spec stopped during its retry keeps attempt 1's failure instead (SPEC §9.1).
   */
  private skipItem(item: QueuedSpec, reason: string): boolean {
    if (item.settled) return false;
    item.settled = true;
    const first = item.firstFailure;
    if (first !== undefined) {
      this.recordRun(item, this.revisionFor(item), first.result, first.baseUrl);
      return false;
    }
    this.recordResult(item, this.revisionFor(item), emptyResult('skipped', reason), []);
    return true;
  }

  /**
   * Persists one result through the regression memory (lifecycle, fingerprints of a passing
   * result, heal routing, SPEC §6, §9.2), its evidence, a flaky retry's `runner` finding
   * (SPEC §9.1), and queues a failure for ANALYZING.
   */
  private recordResult(
    item: QueuedSpec,
    revisionId: string,
    raw: ResultRecord,
    evidence: readonly EvidenceRecord[],
    run?: { readonly result: RetriedSpecResult; readonly baseUrl: string },
  ): void {
    const { spec } = item;
    const result = redactDeep(raw, this.redactor);
    const retried = run?.result;
    const stored = this.storeResult(revisionId, result, retried);
    const resultId = stored.resultId;
    const evidenceIds =
      evidence.length > 0
        ? this.init.store.insertEvidence(
            this.init.runId,
            'result',
            resultId,
            redactDeep(evidence, this.redactor),
          )
        : [];
    if (
      result.status !== 'skipped' &&
      (spec.origin === 'llm' || spec.origin === 'adaptive') &&
      item.kept === undefined
    ) {
      this.executedSpecs += 1;
    }
    this.results.push({ priority: spec.priority, status: result.status });

    let note: string | undefined;
    if (stored.heal === 'pending') {
      this.regression.healsPending += 1;
      note = 'passed with heal (pending approval)';
    } else if (stored.heal === 'revision') {
      this.regression.healsApplied += 1;
      note = 'passed with heal (new revision)';
    } else if (retried?.locatorUpdate !== undefined && retried.locatorUpdate !== null) {
      this.regression.locatorUpdates += 1;
      note = 'locator update needed';
    }
    if (result.status === 'flaky') {
      this.regression.flaky += 1;
      note ??= 'flaky: passed on retry';
    }
    if (stored.retired) this.regression.retired += 1;
    this.emit({
      type: 'test_finished',
      testId: spec.slug,
      result: {
        slug: spec.slug,
        status: result.status,
        priority: spec.priority,
        durationMs: result.durationMs,
        failedStepIndex: result.failedStepIndex,
        errorMessage: result.errorMessage,
        ...(retried === undefined || retried.attempts === 1 ? {} : { attempts: retried.attempts }),
        ...(stored.heal === null ? {} : { heal: stored.heal }),
        ...(note === undefined ? {} : { note }),
      },
    });

    if (retried?.runnerFinding !== null && retried?.runnerFinding !== undefined) {
      const paths = new Map<string, string>();
      evidence.forEach((row, index) => {
        const id = evidenceIds[index];
        if (id !== undefined) paths.set(row.pathOrJson, id);
      });
      this.reportFinding(runnerFinding(this.init.runId, resultId, retried.runnerFinding, paths));
    }
    if (
      run !== undefined &&
      (result.status === 'failed' || result.status === 'timeout') &&
      !run.result.cancelled
    ) {
      const target = specTarget(spec, run.baseUrl);
      this.failures.push({
        title: spec.title,
        urlPath: pathOf(target ?? run.result.finalUrl) ?? '/',
      });
      this.candidates.push({
        resultId,
        spec,
        result: run.result,
        evidence: evidence.flatMap((row, index) => {
          const id = evidenceIds[index];
          return id === undefined ? [] : [{ id, kind: row.kind, path: row.pathOrJson }];
        }),
        target: target ?? run.result.finalUrl,
        urlPath: pathOf(target ?? run.result.finalUrl) ?? '/',
      });
    }
    this.score = this.computeScore();
    this.emit({ type: 'score_updated', score: this.score });
  }

  /**
   * Stores the result with `SpecStore.recordResult`. A heal or fingerprint the store refuses (for
   * example a locator the redactor changed) is dropped rather than losing the result.
   */
  private storeResult(
    revisionId: string,
    result: ResultRecord,
    retried: RetriedSpecResult | undefined,
  ): { resultId: string; heal: 'pending' | 'revision' | null; retired: boolean } {
    const base = {
      status: result.status,
      attempts: retried?.attempts ?? 1,
      durationMs: result.durationMs,
      failedStepIndex: result.failedStepIndex,
      errorMessage: result.errorMessage,
      actionHistory: result.actionHistory,
    };
    const passed = result.status === 'passed' || result.status === 'flaky';
    const heals = passed && retried?.healed === true ? (retried.heals ?? []) : [];
    const fingerprints = passed ? (retried?.fingerprints ?? []) : [];
    const attempts: [readonly HealRecord[], readonly StepFingerprint[]][] = [
      [heals, fingerprints],
      [[], fingerprints],
      [[], []],
    ];
    for (const [healedSteps, prints] of attempts) {
      try {
        const recorded = this.specStore.recordResult(
          this.init.runId,
          revisionId,
          {
            ...base,
            healedSteps: healedSteps.map((heal) => ({ ...heal, matched: [...heal.matched] })),
          },
          prints,
        );
        if (recorded.statusChange?.toStatus === 'retired') {
          this.log('info', `a spec was retired after repeated failures`);
        }
        return {
          resultId: recorded.resultId,
          heal: recorded.heal?.kind ?? null,
          retired: recorded.statusChange?.toStatus === 'retired',
        };
      } catch (error) {
        if (healedSteps.length > 0 || prints.length > 0) continue;
        this.log('warn', `the result could not be stored with its history: ${message(error)}`);
        break;
      }
    }
    return {
      resultId: this.init.store.insertResult(this.init.runId, revisionId, result),
      heal: null,
      retired: false,
    };
  }

  /** Emits and persists a finding and lists it in the summary. */
  private reportFinding(raw: Finding, location = 'unknown'): void {
    // Only JSON values are stored in `critic_json`.
    const finding: Finding = {
      ...raw,
      critic: JSON.parse(JSON.stringify(raw.critic ?? null)) as Finding['critic'],
    };
    const event = this.emit({ type: 'finding', finding });
    if (event.type !== 'finding') return;
    const emitted = event.finding;
    this.safely(() => {
      this.init.store.insertFinding(emitted);
    });
    this.findings.push({
      id: emitted.id,
      source: emitted.source,
      severity: emitted.severity,
      category: emitted.category,
      confidence: emitted.confidence,
      title: emitted.title,
      location: this.redactor.redact(location),
      patchStatus: emitted.patchStatus,
      resultId: emitted.resultId,
      target: emitted.target,
      ...(emitted.ruleId === null ? {} : { ruleId: emitted.ruleId }),
      ...(emitted.verification === undefined ? {} : { verification: emitted.verification }),
    });
  }

  // ---------------------------------------------------------------- visual regression

  /**
   * Visual regression of kept pages (SPEC §9.5). A kept page is a page this run crawled whose
   * path (path and query of its final URL) is the first `goto` of a spec of the project that was
   * `kept` when the run started. Each is captured at the fixed viewport and compared with its
   * approved baseline; the first capture becomes the baseline. A change above 1 % gives a
   * `visual` finding owned by the page with the diff image as its `visual_diff` evidence. Bounded
   * by the visual sub-budget and the deadline; never fatal.
   */
  private async checkVisual(): Promise<void> {
    const browser = this.init.orchestrator.stages.browser;
    const pool = this.pool;
    if (browser.captureVisual === undefined || pool === undefined) return;
    const keptPaths = new Set<string>();
    for (const spec of this.keptIdentities) {
      const first = spec.steps[0];
      if (first?.action !== 'goto') continue;
      const path = pagePathOf(first.path);
      if (path !== null) keptPaths.add(path);
    }
    if (keptPaths.size === 0) return;
    const targets = new Map<string, { readonly id: string; readonly url: string }>();
    for (const { id, page } of this.pages) {
      const path = pagePathOf(page.url);
      if (path !== null && keptPaths.has(path) && !targets.has(path)) {
        targets.set(path, { id, url: page.url });
      }
    }
    if (targets.size === 0) return;
    const summary = { checked: 0, baselinesCreated: 0, changed: 0, notCaptured: 0 };
    this.visual = summary;
    const budget = Math.min(this.budgets.visualMs, this.remainingMs());
    const signal = this.phaseSignal(budget);
    const expiresAt = performance.now() + budget;
    const stopped = (): boolean => signal.aborted || performance.now() >= expiresAt;
    const viewport = DEFAULT_VISUAL_VIEWPORT;
    for (const [pagePath, target] of targets) {
      if (stopped()) {
        summary.notCaptured += 1;
        continue;
      }
      let png: Buffer | null;
      try {
        png = await raceAbort(
          browser.captureVisual(pool, {
            url: target.url,
            originSet: this.origins,
            viewport,
            timeoutMs: Math.min(VISUAL_CAPTURE_TIMEOUT_MS, budget),
            signal,
          }),
          signal,
        );
      } catch {
        png = null;
      }
      if (png === null || stopped()) {
        summary.notCaptured += 1;
        continue;
      }
      try {
        signal.throwIfAborted();
        const input = {
          projectId: this.init.projectId,
          pagePath,
          viewport,
          runId: this.init.runId,
          pageId: target.id,
          png,
          now: this.init.now(),
          signal,
        };
        const result = await raceAbort(
          compareWithBaseline(this.init.orchestrator.db, this.init.orchestrator.dataDir, input),
          signal,
        );
        if (stopped()) {
          summary.notCaptured += 1;
          continue;
        }
        summary.checked += 1;
        if (result.status === 'baseline_created') summary.baselinesCreated += 1;
        if (result.status !== 'changed') continue;
        summary.changed += 1;
        const [diffEvidenceId] = this.init.store.insertEvidence(
          this.init.runId,
          'page',
          target.id,
          [{ kind: 'visual_diff', pathOrJson: result.diffImagePath }],
        );
        if (diffEvidenceId === undefined) continue;
        this.reportFinding(
          buildVisualFinding({
            runId: this.init.runId,
            pageId: target.id,
            pagePath,
            result,
            diffEvidenceId,
          }),
          pagePath,
        );
      } catch (error) {
        summary.notCaptured += 1;
        if (!signal.aborted) {
          this.log('warn', `visual check of ${pagePath} failed: ${message(error)}`);
        }
      }
    }
    if (summary.notCaptured > 0) this.incomplete = true;
    if (summary.notCaptured > 0 && stopped() && !this.work.aborted) {
      this.log('warn', `visual checks stopped at their ${seconds(budget)} budget`);
    }
    this.work.throwIfAborted();
    this.log(
      'info',
      `visual regression: ${String(summary.checked)} kept page(s) compared, ${String(summary.baselinesCreated)} new baseline(s), ${String(summary.changed)} changed`,
    );
  }

  // ---------------------------------------------------------------- analyzing

  /**
   * ANALYZING (SPEC §4.7, §8.1): groups the failed results, diagnoses them with the catalog,
   * maps their stacks, sends only unexplained groups to the analyzer model while calls are left,
   * and reports each finding as it is made. Bounded by the analyze sub-budget and the deadline.
   */
  private async analyzeFailures(): Promise<void> {
    const candidates = this.candidates.splice(0);
    if (candidates.length === 0) {
      this.skipPhase('analyzing');
      return;
    }
    this.enterPhase('analyzing');
    const signal = this.phaseSignal(this.budgets.analyzeMs);
    const llm = this.llm;
    // Stored evidence is read back through the writer's canonical run directory only.
    const evidenceDir = await EvidenceWriter.open(this.init.orchestrator.dataDir).then(
      (writer) => writer.scope('runs', this.init.runId).dir,
      () => undefined,
    );
    const analysis = new FailureAnalysis({
      runId: this.init.runId,
      redactor: () => this.redactor,
      log: (level, text) => {
        this.log(level, text);
      },
      insertEvidence: (resultId, items) => {
        try {
          return this.init.store.insertEvidence(
            this.init.runId,
            'result',
            resultId,
            redactDeep(items, this.redactor),
          );
        } catch {
          return [];
        }
      },
      report: (finding, location) => {
        this.reportFinding(finding, location);
      },
      analyze: async (input) =>
        llm === undefined ? null : await llm.analyze(input, this.adaptiveReserve()),
      // One call per adaptive round still to come stays reserved for ADAPTING (SPEC §3.2).
      analysisAvailability: async () =>
        llm === undefined ? 'no_model' : await llm.analysisAvailability(this.adaptiveReserve()),
      services: () => {
        try {
          return this.app?.output?.() ?? [];
        } catch {
          return [];
        }
      },
      paths: this.init.preflight.paths,
      origins: this.origins,
      loopbackOnly: this.init.preflight.attach?.loopback ?? true,
      frameworks: this.frameworks,
      ...(evidenceDir === undefined ? {} : { evidenceDir }),
      ...(this.hostPins === undefined ? {} : { hostPins: this.hostPins }),
      webRoots: () =>
        webRootsFor({
          plan: this.launchPlan,
          origins: new Map([...this.services].map(([name, service]) => [name, service.url])),
          workspaceRoot: this.init.preflight.paths?.root,
          ...(this.init.preflight.attach === undefined
            ? {}
            : { attachOrigin: this.init.preflight.attach.origin }),
        }),
    });
    try {
      const outcome = await analysis.run(candidates, signal, this.budgets.analyzeMs);
      this.log(
        'info',
        `analyzed ${String(outcome.groups)} failure group(s): ${String(outcome.catalog)} by the known-failure catalog, ${String(outcome.llm)} by the analyzer model, ${String(outcome.evidenceOnly)} from evidence only`,
      );
      if (outcome.notAnalyzed > 0 && !this.work.aborted) {
        const text = `analysis stopped at its ${seconds(this.budgets.analyzeMs)} budget; ${String(outcome.notAnalyzed)} failure group(s) not analyzed`;
        this.incomplete = true;
        this.diagnosis.push(text);
        this.log('warn', text);
      }
    } catch (error) {
      if (this.work.aborted) throw error;
      this.log('warn', `failure analysis failed: ${message(error)}`);
    }
    this.work.throwIfAborted();
    this.donePhase('analyzing', llm?.info());
  }

  // ---------------------------------------------------------------- adapting

  /**
   * ADAPTING (SPEC §3.1, §4.7): while adaptive rounds remain and the call counter, the one test
   * cap and the run's time allow, each round requests at most N new specs aimed at the analysis
   * (failures, findings, uncovered pages), admits only new and relevant ones as `adaptive`, runs
   * them (RUNNING) and analyzes their failures (ANALYZING). Without a usable planner model it is
   * skipped, deterministically. The deadline ends it like any other phase: a partial report.
   */
  private async adaptRounds(): Promise<void> {
    const rounds = BUDGETS[this.init.mode].adaptiveRounds;
    if (rounds < 1) return;
    const summary: { -readonly [K in keyof AdaptiveSummary]: AdaptiveSummary[K] } = {
      rounds: 0,
      requested: 0,
      accepted: 0,
      duplicates: 0,
      irrelevant: 0,
      stopReason: null,
    };
    this.adaptive = summary;
    const llm = this.llm;
    const pool = this.pool;
    const execution = this.execution;
    const targeted = new Set<string>();
    let gate: AdaptiveGate | undefined;
    for (let round = 1; ; round += 1) {
      this.work.throwIfAborted();
      const stop =
        round > rounds
          ? 'round_cap'
          : llm === undefined || pool === undefined || execution === undefined
            ? 'no_llm'
            : await this.adaptiveStop(llm);
      if (stop !== null) {
        summary.stopReason = stop;
        if (round === 1) this.skipPhase('adapting', llm?.info());
        this.log('info', ADAPTIVE_STOP_MESSAGES[stop]);
        return;
      }
      // Checked above; repeated for the type checker.
      if (llm === undefined || pool === undefined || execution === undefined) return;
      gate ??= this.adaptiveGate(execution.baseUrl);

      this.enterPhase('adapting');
      const maxTests = BUDGETS[this.init.mode].maxTests;
      const size = adaptiveRequestSize(
        maxTests - this.acceptedTests,
        await llm.calibratedMaxTests(),
      );
      const plan = buildAdaptivePlan({
        failures: this.failures,
        findings: this.findings,
        routes: this.routes,
        pageUrls: this.pageUrls,
        specs: this.runSpecs,
        targeted,
        limit: size,
      });
      if (plan.tests.length === 0) {
        this.donePhase('adapting');
        summary.stopReason = 'no_targets';
        this.log('info', ADAPTIVE_STOP_MESSAGES.no_targets);
        return;
      }
      summary.rounds += 1;
      summary.requested += size;
      const accepted: TestSpec[] = [];
      let duplicates = 0;
      let irrelevant = 0;
      const admitted = (): QueuedSpec[] => this.admitAdaptive(accepted, maxTests);
      try {
        const outcome = await llm.adapt({
          context: {
            mode: this.init.mode,
            maxTests: size,
            projectName: this.projectName,
            routes: this.routes,
            pages: [...this.plannedPages],
          },
          plan,
          maxTests: size,
          routes: this.routes,
          pageUrls: [...this.pageUrls],
          existing: this.existingIdentities(),
          signal: this.phaseSignal(this.budgets.generateMs),
          phaseMs: this.budgets.generateMs,
          onSpec: (generated) => {
            const spec: TestSpec = { ...generated, origin: 'adaptive' };
            const verdict = this.isBlockedIdentity(spec) ? 'duplicate' : gate?.check(spec);
            if (verdict === 'duplicate') duplicates += 1;
            else if (verdict === 'irrelevant') irrelevant += 1;
            else accepted.push(spec);
          },
        });
        duplicates +=
          (outcome.rejected.duplicate_slug ?? 0) +
          (outcome.rejected.duplicate_steps ?? 0) +
          (outcome.rejected.duplicate_title ?? 0);
        irrelevant += outcome.rejected.unknown_route ?? 0;
        summary.duplicates += duplicates;
        summary.irrelevant += irrelevant;
        this.donePhase('adapting', llm.info());
        if (outcome.status === 'unavailable') {
          summary.stopReason = 'no_llm';
          this.log('info', ADAPTIVE_STOP_MESSAGES.no_llm);
          return;
        }
      } catch (error) {
        // Stopped mid-request: what was accepted is still listed, as skipped (SPEC §3.5).
        if (this.work.aborted) {
          for (const item of admitted()) this.skipItem(item, 'run stopped');
        }
        throw error;
      }
      const items = admitted();
      this.log(
        'info',
        `adaptive round ${String(round)}: requested ${String(size)} spec(s) for ${String(plan.tests.length)} focus area(s); ${String(items.length)} accepted, ${String(duplicates)} duplicate(s), ${String(irrelevant)} irrelevant`,
      );
      if (items.length === 0) {
        summary.stopReason = 'nothing_new';
        this.log('info', ADAPTIVE_STOP_MESSAGES.nothing_new);
        return;
      }
      await this.runAdaptive(items, pool, execution);
      await this.analyzeFailures();
    }
  }

  /**
   * LLM calls failure analysis leaves for the adaptive rounds still to come: one per round of the
   * mode not yet run. Zero once ADAPTING has stopped.
   */
  private adaptiveReserve(): number {
    const rounds = BUDGETS[this.init.mode].adaptiveRounds;
    if (rounds < 1 || (this.adaptive !== undefined && this.adaptive.stopReason !== null)) {
      return 0;
    }
    return Math.max(0, rounds - (this.adaptive?.rounds ?? 0));
  }

  /** Why no further round can start now, or null when one can (SPEC §3.1, §3.2). */
  private async adaptiveStop(llm: LlmRun): Promise<AdaptiveStopReason | null> {
    const availability = await llm.adaptAvailability();
    if (availability === 'no_model') return 'no_llm';
    if (availability === 'no_calls') return 'llm_calls';
    if (BUDGETS[this.init.mode].maxTests - this.acceptedTests < 1) return 'test_cap';
    if (this.remainingMs() < this.adaptiveMinRemainingMs()) return 'time';
    return null;
  }

  /**
   * A round starts only with this much time left: the adaptive minimum, and once the run scans or
   * probes, the time kept for SCANNING and PROBING plus a margin (SPEC §3.1).
   */
  private adaptiveMinRemainingMs(): number {
    const reserve =
      (this.scanner?.active === true ? this.budgets.scanReserveMs : 0) +
      (this.probes?.active === true ? this.budgets.probeReserveMs : 0);
    if (reserve === 0) return ADAPTIVE_MIN_REMAINING_MS;
    return Math.max(ADAPTIVE_MIN_REMAINING_MS, reserve + SCAN_RESERVE_MARGIN_MS);
  }

  /** The admission gate, knowing every spec of the run and the project's kept ones. */
  private adaptiveGate(baseUrl: string): AdaptiveGate {
    const gate = new AdaptiveGate({
      routes: this.routes,
      pageUrls: this.pageUrls,
      origins: this.origins,
      baseUrl,
    });
    for (const spec of this.keptIdentities) gate.remember(spec.slug, spec.steps);
    for (const spec of this.runSpecs) gate.remember(spec.slug, spec.steps);
    return gate;
  }

  /** What the adaptive request must not repeat: this run's specs, then the project's kept ones. */
  private existingIdentities(): SpecIdentity[] {
    const out: SpecIdentity[] = [];
    const seen = new Set<string>();
    for (const spec of [...this.runSpecs, ...this.keptIdentities]) {
      if (seen.has(spec.slug)) continue;
      seen.add(spec.slug);
      out.push({ slug: spec.slug, title: spec.title, steps: spec.steps });
    }
    return out;
  }

  /** Admits the accepted adaptive specs under the one test cap; empties `accepted`. */
  private admitAdaptive(accepted: TestSpec[], maxTests: number): QueuedSpec[] {
    const items: QueuedSpec[] = [];
    for (const spec of accepted.splice(0)) {
      if (this.slugs.has(spec.slug) || this.acceptedTests >= maxTests) continue;
      this.slugs.add(spec.slug);
      this.acceptedTests += 1;
      this.acceptedSpecs += 1;
      this.runSpecs.push(specIdentity(spec));
      items.push({ spec, settled: false });
    }
    if (this.adaptive !== undefined) this.adaptive.accepted += items.length;
    return items;
  }

  /**
   * RUNNING for one adaptive batch, on the run's pool, within the run sub-budget and the time left.
   * A spec that requires authentication uses the run's one login, or is skipped with its reason.
   */
  private async runAdaptive(
    items: readonly QueuedSpec[],
    pool: BrowserPool,
    execution: { readonly baseUrl: string; readonly evidence: EvidenceWriter },
  ): Promise<void> {
    const window = new RunWindow(Math.min(this.budgets.runMs, this.remainingMs()), this.work);
    const signal = window.signal;
    this.runningEntered = true;
    this.enterPhase('running');
    // The run's one login, if no earlier spec needed it yet (SPEC §3.3).
    const stage = this.init.orchestrator.stages.auth;
    if (this.auth.status === 'idle' && items.some((item) => item.spec.requiresAuth)) {
      const login =
        stage?.loginSpec === undefined
          ? this.generatedLogin
          : resolveLoginSpec(stage.loginSpec, execution.baseUrl);
      if (stage === undefined) this.auth = { status: 'skip', reason: NO_CREDENTIALS };
      else if (login !== null) this.auth = await this.login(stage, pool, login, signal);
    }
    const queue = [...items];
    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal.aborted) return;
        const item = queue.shift();
        if (item === undefined) return;
        if (item.spec.requiresAuth) {
          const state = this.auth;
          if (state.status !== 'ok') {
            this.skipItem(item, state.status === 'skip' ? state.reason : NO_CREDENTIALS);
            continue;
          }
          item.storageState = state.storageState;
        }
        this.inFlight.add(item);
        try {
          await this.executeSpec(pool, item, execution.baseUrl, execution.evidence, signal);
        } finally {
          this.inFlight.delete(item);
        }
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.max(1, Math.min(this.workers, queue.length)) }, worker),
      );
    } finally {
      window.close();
    }
    if (signal.aborted) {
      let skipped = 0;
      for (const item of items) {
        if (this.skipItem(item, this.work.aborted ? 'run stopped' : 'run budget exhausted')) {
          skipped += 1;
        }
      }
      if (!this.work.aborted) {
        const text = `adaptive tests stopped at the ${seconds(window.budgetMs)} run budget; ${String(skipped)} accepted test(s) skipped`;
        this.incomplete = true;
        this.partialReason ??= 'run_budget';
        this.diagnosis.push(text);
        this.log('warn', text);
      }
    }
    this.work.throwIfAborted();
    this.donePhase('running');
  }

  private recordPage(raw: CrawledPage): void {
    const crawled = redactDeep(raw, this.redactor);
    const page: PageRecord = {
      url: crawled.url,
      documentStatus: crawled.status,
      pageErrors: crawled.pageErrors.length,
      consoleErrors: crawled.consoleErrors.filter((entry) => entry.source === 'page').length,
      httpErrorResponses: crawled.httpErrors.length,
      transportFailures: crawled.failedRequests.length,
      axeStatus: crawled.axe.status,
      axeViolations: crawled.axe.violations,
      lcpMs: crawled.vitals.lcpMs,
      cls: crawled.vitals.cls,
      ttfbMs: crawled.vitals.ttfbMs,
      screenshotPath: crawled.screenshotPath,
    };
    const id = this.init.store.insertPage(this.init.runId, page);
    this.plannedPages.push({ url: crawled.url, title: crawled.title, status: crawled.status });
    this.pageUrls.push(crawled.requestedUrl);
    if (crawled.url !== crawled.requestedUrl) this.pageUrls.push(crawled.url);
    const rows = pageEvidence(crawled);
    const evidenceIds = this.init.store.insertEvidence(this.init.runId, 'page', id, rows);
    const errors = pageErrorCount(crawled);
    this.pages.push({ id, page, errors });
    this.captureProbeSurface(crawled);
    this.headerPages.push({
      url: crawled.url,
      status: crawled.status,
      documentHeaders: crawled.documentHeaders ?? null,
      ...(crawled.documentTarget === undefined ? {} : { documentTarget: crawled.documentTarget }),
    });
    const byImpact = crawled.axe.byImpact;
    this.emit({
      type: 'page_discovered',
      url: page.url,
      status: page.documentStatus ?? 0,
      errors,
      axe: {
        status: crawled.axe.status,
        minor: byImpact.minor,
        moderate: byImpact.moderate,
        serious: byImpact.serious,
        critical: byImpact.critical,
      },
    });
    if (page.axeStatus === 'ok') {
      const screenshot = evidenceIds[rows.findIndex((row) => row.kind === 'screenshot')];
      const finding = a11yFinding(this.init.runId, id, page, screenshot);
      if (finding !== null) this.reportFinding(finding);
    }
    // Every page changes the stability denominator and may add a page error; a scanned one
    // also counts toward the a11y score (SPEC §7). Scanned or not, the score is recomputed.
    this.score = this.computeScore();
    this.emit({ type: 'score_updated', score: this.score });
  }

  private recordService(
    name: string,
    status: ServiceSummary['status'],
    url: string | undefined,
    detail: string | undefined,
  ): void {
    const previous = this.services.get(name);
    this.services.set(name, {
      name,
      status,
      url: url ?? previous?.url ?? null,
      detail: detail === undefined ? (previous?.detail ?? null) : this.redactor.redact(detail),
      stderrTail: previous?.stderrTail ?? [],
    });
  }

  private computeScore(): HealthScore {
    const pages: ScorePage[] = this.pages.map(({ id, page }) => ({
      id,
      pageError: page.pageErrors > 0,
      axeStatus: page.axeStatus,
      axeViolations: page.axeViolations,
    }));
    const security =
      this.scanner === undefined
        ? undefined
        : securityScoreInput(
            this.findings.map((finding) => ({
              source: finding.source,
              category: finding.category,
              severity: finding.severity,
              confidence: finding.confidence,
              ruleId: finding.ruleId ?? null,
              target: finding.target,
              verification: finding.verification ?? null,
            })),
            this.scannerSummary(),
          );
    const score = computeHealthScore({
      tests: this.results,
      pages,
      ...(security === undefined ? {} : { security }),
    });
    return { ...score, notes: [...score.notes] };
  }

  /** The scanner summary with the probe summary inside it (`runs.scanner_json`). */
  private scannerSummary(): ScannerSummary | undefined {
    if (this.scanner === undefined) return undefined;
    const summary = this.scanner.summary();
    return this.probes === undefined ? summary : { ...summary, probes: this.probes.summary() };
  }

  // ---------------------------------------------------------------- finish

  private async finish(error: unknown): Promise<RunSummary> {
    const lastPhase = this.phase;
    if (!this.cancelController.signal.aborted) {
      const deadline = this.deadlineController.signal.aborted;
      if (deadline) {
        this.log('warn', 'the run deadline was reached; reporting what was gathered so far');
      }
      if (deadline || error === undefined) this.enterPhase('reporting');
    }

    // Preparation that never got to planning (the app did not start) stops now.
    await this.stopLlm();

    // Owned processes are stopped before the run is reported finished: a front end may exit as
    // soon as it sees `run_finished`. The wait is bounded, so a stalled teardown never blocks
    // the report past the run deadline (or past the cancel limit once a cancel was requested).
    await this.teardown();

    // The terminal outcome is decided here, at the moment it is committed: a cancel requested
    // while teardown ran still ends the run as cancelled.
    this.committed = true;
    const cancelled = this.cancelController.signal.aborted;
    const deadline = !cancelled && this.deadlineController.signal.aborted;
    const declined: unknown = this.failController.signal.aborted
      ? this.failController.signal.reason
      : undefined;
    const failure: unknown = error ?? declined;
    const failed = !cancelled && !deadline && failure !== undefined;
    let outcome: RunOutcome = 'completed';
    if (cancelled) outcome = 'cancelled';
    else if (failed) outcome = 'failed';
    if (deadline) this.partialReason = 'deadline';
    if (cancelled) this.partialReason = 'cancelled';
    const errorText = failed
      ? this.redactor.redact(message(failure))
      : cancelled
        ? this.cancelReason
        : null;
    if (failed) this.log('error', `run failed: ${errorText ?? ''}`);

    // SCANNING cut short: what the scanner computed is still reported (security n/a).
    this.scanner?.finish(cancelled ? 'cancelled' : deadline ? 'deadline' : null);
    // Probes cut short keep their findings and are `incomplete`; open questions are withdrawn.
    this.probes?.finish(cancelled ? 'cancelled' : deadline ? 'deadline' : null);

    // The final score covers every recorded page, result and scanner finding, whatever ended the
    // run.
    if (this.pages.length > 0 || this.results.length > 0 || this.scanner?.hasScanned === true) {
      this.score = this.computeScore();
    }
    const finishedAt = this.init.now();
    const partial = this.partialReason !== null || this.incomplete || outcome !== 'completed';
    if (this.phase === 'reporting') this.donePhase('reporting');
    const metrics = this.metrics(finishedAt);
    const terminal: RunPhase = outcome === 'completed' ? 'done' : outcome;
    const summary: RunSummary = {
      runId: this.init.runId,
      status: outcome,
      partial,
      partialReason: this.partialReason,
      mode: this.init.mode,
      target: this.init.target,
      origins: [...this.origins.list()],
      lastPhase,
      startedAt: this.init.startedAt,
      finishedAt,
      services: [...this.services.values()],
      pages: this.pages.map(({ page, errors }) => ({
        url: page.url,
        status: page.documentStatus,
        errors,
      })),
      tests: this.testCounts(),
      score: this.score,
      diagnosis: [...this.diagnosis],
      error: errorText,
      metrics: { ...metrics, totalMs: finishedAt - this.init.startedAt },
      ...(this.llm === undefined ? {} : { llm: this.llm.info() }),
      findings: [...this.findings],
      regression: { ...this.regression },
      ...(this.adaptive === undefined ? {} : { adaptive: { ...this.adaptive } }),
      ...(this.openapi?.summary() === undefined ? {} : { openapi: this.openapi.summary() }),
      ...(this.visual === undefined ? {} : { visual: { ...this.visual } }),
      ...(this.scanner === undefined ? {} : { scanner: this.scannerSummary() }),
    };
    this.setPhase(terminal);
    this.emit({ type: 'phase', phase: terminal, status: 'done', elapsedMs: this.elapsed() });
    const event = this.emit({ type: 'run_finished', summary, partial });
    const finalSummary = event.type === 'run_finished' ? event.summary : summary;
    this.safely(() => {
      this.init.store.finishRun(this.init.runId, {
        status: outcome,
        phase: terminal,
        finishedAt,
        partial,
        score: finalSummary.score,
        metrics: finalSummary.metrics,
        scanner: finalSummary.scanner ?? null,
      });
    });
    return finalSummary;
  }

  /**
   * When the wait for teardown ends: the run's hard deadline, or (once a cancel was requested)
   * the cancel's own teardown limit, whichever is earlier.
   */
  private teardownLimit(): number {
    const hard = this.init.startedAt + this.totalMs;
    if (this.cancelledAt === undefined) return hard;
    return Math.min(hard, this.cancelledAt + CANCEL_TEARDOWN_LIMIT_MS);
  }

  /**
   * The deadline handed to the process teardown: what is left of the cancel budget once a cancel
   * was requested, otherwise the time until the report must wait no longer. A margin keeps the
   * teardown's own report ahead of the moment the wait gives up on it.
   */
  private teardownBudget(): number {
    const now = this.init.now();
    const limit =
      this.cancelledAt === undefined
        ? this.teardownLimit()
        : Math.min(this.teardownLimit(), this.cancelledAt + CANCEL_BUDGET_MS);
    const budget = limit - now - TEARDOWN_REPORT_MARGIN_MS;
    // A cancel budget spent elsewhere still leaves teardown a moment to try, within the wait.
    const floor = Math.min(MIN_TEARDOWN_MS, this.teardownLimit() - now - TEARDOWN_REPORT_MARGIN_MS);
    return Math.max(0, budget, floor);
  }

  /** Stops what this run started: the browser pool and owned processes, never attached apps. */
  private async teardown(): Promise<void> {
    const tasks: Promise<unknown>[] = [];
    const pool = this.pool;
    const app = this.app;
    this.pool = undefined;
    this.app = undefined;
    // A SAST walk or audit still running is stopped (the audit kills its process tree).
    this.scanner?.close();
    if (this.openapi !== undefined) tasks.push(this.openapi.close());
    // The authenticated state lives only as long as the run.
    this.auth = { status: 'idle' };
    if (this.init.orchestrator.stages.auth !== undefined) {
      tasks.push(rm(this.authDir(), { recursive: true, force: true }).catch(() => undefined));
    }
    if (pool !== undefined) tasks.push(pool.close().catch(() => undefined));
    if (app !== undefined) {
      const teardown = app.teardown({ timeoutMs: this.teardownBudget() }).then(
        (report) => {
          for (const survivor of report.survivors) {
            this.log(
              'warn',
              `process ${String(survivor.pid)} of ${survivor.service} survived teardown${survivor.commandLine === undefined ? '' : `: ${survivor.commandLine}`}`,
            );
          }
          if (report.busyPorts.length > 0) {
            this.log('warn', `port(s) ${report.busyPorts.join(', ')} still in use after teardown`);
          }
          if (report.unverifiable > 0) {
            this.log(
              'warn',
              report.timedOut === true
                ? `teardown reached its deadline; ${String(report.unverifiable)} process(es) were not verified stopped and may survive`
                : `${String(report.unverifiable)} process(es) could not be identified and may survive`,
            );
          }
        },
        (error: unknown) => {
          this.log('warn', `teardown failed: ${message(error)}`);
        },
      );
      tasks.push(teardown);
    }
    if (tasks.length === 0) return;
    const progress = { settled: false };
    const all = Promise.allSettled(tasks).then(() => {
      progress.settled = true;
    });
    // A cancel requested during the wait shortens it to the cancel's limit.
    while (!progress.settled) {
      const remaining = this.teardownLimit() - this.init.now();
      if (remaining <= 0) break;
      let timer: NodeJS.Timeout | undefined;
      let onCancel: (() => void) | undefined;
      const cancelSignal = this.cancelController.signal;
      const wasCancelled = cancelSignal.aborted;
      await Promise.race([
        all,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
          if (!wasCancelled) {
            onCancel = resolve;
            cancelSignal.addEventListener('abort', onCancel, { once: true });
          }
        }),
      ]);
      clearTimeout(timer);
      if (onCancel !== undefined) cancelSignal.removeEventListener('abort', onCancel);
    }
    if (!progress.settled) {
      const text =
        'teardown did not finish in time; processes this run started may still be running';
      this.incomplete = true;
      this.diagnosis.push(text);
      this.log('warn', text);
    }
  }

  private metrics(finishedAt: number): RunMetrics {
    return {
      totalMs: finishedAt - this.init.startedAt,
      phaseMs: { ...this.phaseMs },
      firstDiagnosticMs: this.firstDiagnosticMs,
      llmCalls: {},
      llmLatencyMs: 0,
      tokensPerSec: null,
      calibratedEstimate: null,
      generatedSpecs: 0,
      ...this.llm?.metrics(),
      acceptedSpecs: this.acceptedSpecs,
      executedSpecs: this.executedSpecs,
      workers: this.workers,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
    };
  }

  private testCounts(): RunSummary['tests'] {
    const counts = { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, timeout: 0 };
    for (const result of this.results) {
      counts.total += 1;
      counts[result.status] += 1;
    }
    return counts;
  }

  // ---------------------------------------------------------------- events and phases

  /** Redacts, validates, persists and fans out one event. Returns the event as emitted. */
  private emit(raw: RunEvent): RunEvent {
    // Only content-bearing strings are redacted; discriminators and enum values stay intact.
    const event = RunEventSchema.parse(redactBySchema(RunEventSchema, raw, this.redactor));
    this.seq += 1;
    const seq = this.seq;
    const ts = this.init.now();
    if (this.firstDiagnosticMs === null && isDiagnosticEvent(event)) {
      this.firstDiagnosticMs = ts - this.init.startedAt;
    }
    this.safely(() => {
      this.init.store.appendEvent(this.init.runId, ts, event.type, JSON.stringify(event));
    });
    try {
      this.init.emit(event, seq, this.init.runId);
    } catch {
      // A failing subscriber never stops the run.
    }
    return event;
  }

  private log(
    level: 'info' | 'warn' | 'error',
    text: string,
    openapiApproval?: OpenApiApprovalRequest,
    probeAuthorisation?: ProbeAuthorisationRequest,
  ): void {
    this.emit({
      type: 'log',
      level,
      message: text,
      ...(openapiApproval === undefined ? {} : { openapiApproval }),
      ...(probeAuthorisation === undefined ? {} : { probeAuthorisation }),
    });
  }

  private enterPhase(phase: RunPhase, llm?: RunLlmInfo): void {
    this.phaseStarted.set(phase, this.init.now());
    this.setPhase(phase);
    this.emit({
      type: 'phase',
      phase,
      status: 'started',
      elapsedMs: this.elapsed(),
      ...(llm === undefined ? {} : { llm }),
    });
  }

  private donePhase(phase: RunPhase, llm?: RunLlmInfo): void {
    const started = this.phaseStarted.get(phase);
    if (started !== undefined) this.phaseMs[phase] = this.init.now() - started;
    this.emit({
      type: 'phase',
      phase,
      status: 'done',
      elapsedMs: this.elapsed(),
      ...(llm === undefined ? {} : { llm }),
    });
  }

  private skipPhase(phase: RunPhase, llm?: RunLlmInfo): void {
    this.emit({
      type: 'phase',
      phase,
      status: 'skipped',
      elapsedMs: this.elapsed(),
      ...(llm === undefined ? {} : { llm }),
    });
  }

  /** Stops LLM preparation that is still running, waiting at most a moment for it. */
  private async stopLlm(): Promise<void> {
    const llm = this.llm;
    if (llm === undefined) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      llm.stop(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LLM_STOP_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private setPhase(phase: RunPhase): void {
    this.phase = phase;
    this.safely(() => {
      this.init.store.setPhase(this.init.runId, phase);
    });
  }

  /** The work signal plus the phase's own sub-budget; the global deadline is part of `work`. */
  private phaseSignal(budgetMs: number): AbortSignal {
    return AbortSignal.any([this.work, AbortSignal.timeout(Math.max(1, budgetMs))]);
  }

  private remainingMs(): number {
    return Math.max(1, this.totalMs - this.budgets.reportMs - this.elapsed());
  }

  private elapsed(): number {
    return Math.max(0, this.init.now() - this.init.startedAt);
  }

  private addSecrets(values: readonly string[]): void {
    const fresh = values.filter((value) => !this.secrets.includes(value));
    if (fresh.length === 0) return;
    this.secrets.push(...fresh);
    this.redactor = createRedactor({ dynamicSecrets: this.secrets });
  }

  /** Persistence failures (for example a database closed at shutdown) never break the run. */
  private safely(write: () => void): void {
    try {
      write();
    } catch {
      // The event still reaches subscribers; the row is lost.
    }
  }
}

/**
 * The pool as one spec sees it: `onAcquired` runs once, when the spec's first browser context has
 * been handed out (not while it waits for a free one).
 */
function onContext(pool: BrowserPool, onAcquired: () => void): BrowserPool {
  return {
    get workers() {
      return pool.workers;
    },
    get closed() {
      return pool.closed;
    },
    withContext: (fn, options) =>
      pool.withContext((context, policy) => {
        onAcquired();
        return fn(context, policy);
      }, options),
    close: () => pool.close(),
  };
}

/** A run budget that can be moved while it runs, measured from when it was created. */
class RunWindow {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly startedAt = performance.now();
  private timer: NodeJS.Timeout | undefined;
  private current = 0;

  constructor(budgetMs: number, work: AbortSignal) {
    this.signal = AbortSignal.any([work, this.controller.signal]);
    this.set(budgetMs);
  }

  get budgetMs(): number {
    return this.current;
  }

  /** Ends the window `budgetMs` after it started; at once when that moment has passed. */
  set(budgetMs: number): void {
    this.current = budgetMs;
    clearTimeout(this.timer);
    if (this.controller.signal.aborted) return;
    const left = budgetMs - (performance.now() - this.startedAt);
    if (left <= 0) {
      this.controller.abort(new Error('run budget'));
      return;
    }
    this.timer = setTimeout(() => {
      this.controller.abort(new Error('run budget'));
    }, left);
    this.timer.unref();
  }

  close(): void {
    clearTimeout(this.timer);
  }
}

/** Only these impacts become findings; minor and moderate ones still count in the axe totals. */
const FINDING_SEVERITY: Partial<Record<AxeImpact, Severity>> = {
  // axe impact describes the barrier for affected users, not the app's functional health, so a
  // critical axe rule ranks below a crash: critical -> high, serious -> medium.
  critical: 'high',
  serious: 'medium',
};
const MAX_A11Y_OBSERVATIONS = 8;
const AXE_RULE_HELP = 'https://dequeuniversity.com/rules/axe/';

/**
 * One a11y finding per page with serious or critical axe violations (SPEC §3.2, §8.4). axe is
 * deterministic, so it is a scanner finding with full confidence; its observations name the
 * violated rules and point at the page's evidence.
 */
function a11yFinding(
  runId: string,
  pageId: string,
  page: PageRecord,
  screenshotEvidenceId: string | undefined,
): Finding | null {
  const relevant = page.axeViolations
    .filter((violation) => FINDING_SEVERITY[violation.impact] !== undefined)
    .sort((a, b) => impactRank(b.impact) - impactRank(a.impact));
  const worst = relevant[0];
  if (worst === undefined) return null;
  const path = pagePath(page.url);
  const ruleIds = relevant.map((violation) => violation.ruleId);
  const evidenceIds = [
    `page:${pageId}`,
    ...(screenshotEvidenceId === undefined ? [] : [screenshotEvidenceId]),
  ];
  const count = relevant.length;
  return {
    id: randomUUID(),
    runId,
    resultId: null,
    pageId,
    source: 'scanner',
    severity: FINDING_SEVERITY[worst.impact] ?? 'medium',
    confidence: 1,
    category: 'a11y',
    title: `${String(count)} serious accessibility violation${count === 1 ? '' : 's'} on ${clip(path, 60)}`,
    observations: relevant.slice(0, MAX_A11Y_OBSERVATIONS).map((violation) => ({
      text: clip(
        `axe rule ${violation.ruleId} (${violation.impact}): ${String(violation.nodes)} element${violation.nodes === 1 ? '' : 's'} on ${path}`,
        300,
      ),
      evidenceIds,
    })),
    hypothesis: clip(
      `The page at ${path} fails the axe-core rules ${ruleIds.join(', ')}; users of assistive technology may not be able to perceive or operate the affected elements.`,
      600,
    ),
    recommendation: `Fix the elements each rule flags; every rule is explained at ${AXE_RULE_HELP}<rule id>.`,
    reproductionSteps: [`Open ${clip(path, 180)}`, 'Run an axe-core scan of the loaded page'],
    patchDiff: null,
    patchStatus: 'none',
    files: [],
    critic: {},
    groupKey: `axe:${path}`,
    ruleId: ruleIds.join(','),
    target: page.url,
  };
}

function impactRank(impact: AxeImpact): number {
  return ['minor', 'moderate', 'serious', 'critical'].indexOf(impact);
}

function pagePath(url: string): string {
  return URL.canParse(url) ? new URL(url).pathname : url;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** The URL of the page a spec tests: its last `goto`, on the entry origin. */
function specTarget(spec: TestSpec, baseUrl: string): string | null {
  const goto = spec.steps.filter((step) => step.action === 'goto').at(-1);
  if (goto?.action !== 'goto' || !URL.canParse(goto.path, baseUrl)) return null;
  return new URL(goto.path, baseUrl).href;
}

function pathOf(url: string | null): string | null {
  return url !== null && URL.canParse(url) ? new URL(url).pathname : null;
}

/**
 * The flaky retry's `runner` finding (SPEC §9.1), owned by its result. Observations cite the
 * stored evidence rows of the files the runner named; without one they cite the result itself.
 */
function runnerFinding(
  runId: string,
  resultId: string,
  draft: RunnerFindingDraft,
  evidenceByPath: ReadonlyMap<string, string>,
): Finding {
  const { observations, ...rest } = draft;
  return {
    ...rest,
    id: randomUUID(),
    runId,
    resultId,
    pageId: null,
    observations: observations.map((observation) => {
      const ids = [
        ...new Set(
          observation.evidencePaths
            .map((path) => evidenceByPath.get(path))
            .filter((id): id is string => id !== undefined),
        ),
      ].slice(0, 5);
      return {
        text: observation.text,
        evidenceIds: ids.length > 0 ? ids : [`result:${resultId}`],
      };
    }),
  };
}

/**
 * Attempt 1 as the result of a retry that will not finish: only a failure the retry could
 * replace is kept (a pass, a skip or a cancelled attempt has nothing to keep).
 */
function interruptedRetry(first: SpecResult): RetriedSpecResult | null {
  if (first.status !== 'failed' && first.status !== 'timeout') return null;
  if (first.cancelled || first.skipReason !== undefined) return null;
  return {
    ...first,
    attempts: 1,
    attemptResults: [first],
    runnerFinding: null,
    retryInterrupted: 'cancelled',
  };
}

function emptyResult(status: ResultRecord['status'], errorMessage: string | null): ResultRecord {
  return { status, durationMs: null, failedStepIndex: null, errorMessage, actionHistory: [] };
}

/** Evidence rows for a crawled page (already redacted): screenshot plus one JSON row per kind. */
function pageEvidence(page: CrawledPage): EvidenceRecord[] {
  const rows: EvidenceRecord[] = [];
  if (page.screenshotPath !== null)
    rows.push({ kind: 'screenshot', pathOrJson: page.screenshotPath });
  if (page.pageErrors.length > 0)
    rows.push({ kind: 'page_error', pathOrJson: JSON.stringify(page.pageErrors) });
  if (page.consoleErrors.length > 0)
    rows.push({ kind: 'console', pathOrJson: JSON.stringify(page.consoleErrors) });
  if (page.httpErrors.length > 0)
    rows.push({ kind: 'http_response', pathOrJson: JSON.stringify(page.httpErrors) });
  if (page.failedRequests.length > 0) {
    rows.push({ kind: 'transport_failure', pathOrJson: JSON.stringify(page.failedRequests) });
  }
  return rows;
}

function specIdentity(spec: TestSpec): Pick<TestSpec, 'slug' | 'title' | 'steps' | 'origin'> {
  return { slug: spec.slug, title: spec.title, steps: spec.steps, origin: spec.origin };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function seconds(ms: number): string {
  return `${String(Math.round(ms / 1000))} s`;
}

/** Path and query of an app path or absolute URL: the key of a kept page (SPEC §9.5). */
function pagePathOf(value: string): string | null {
  const parsed = URL.parse(value, 'http://localhost');
  return parsed === null ? null : `${parsed.pathname}${parsed.search}`;
}
