import { eq } from 'drizzle-orm';
import type {
  MethodHandlers,
  OpenApiApprovalRequest,
  ProbeAuthorisationRequest,
  ProvisioningProgressParams,
  RunSummary,
} from '@verdict/shared';
import { DbCalibrationCache } from '../ai/calibrator.js';
import { DbSettingsStore, DynamicSecretSet } from '../ai/profiles/index.js';
import { TestCredentialStore, type TestCredentialSource } from '../auth/credentials.js';
import { listConsentHistory, recordConsent } from '../consent-history/index.js';
import type { DatabaseService } from '../db/database.js';
import { projects, settings, workspaceTrust } from '../db/schema.js';
import type { PhaseBudgets } from '../orchestrator/budgets.js';
import {
  RunOrchestrator,
  RunRefusedError,
  type RunEventListener,
} from '../orchestrator/run-orchestrator.js';
import { createStoredLlmStage } from '../orchestrator/llm-stage.js';
import { normaliseProbeOrigin } from '../orchestrator/probe-run.js';
import { eligibleOpenApiKeys } from '../orchestrator/openapi-stage.js';
import { createDefaultStages, type RunStages } from '../orchestrator/stages.js';
import { bundledRuntimeDir } from '../policy/bundled-runtime.js';
import type { ConfirmationPort } from '../policy/confirmation.js';
import { PathPolicy } from '../policy/path-policy.js';
import {
  appDataDirInsideProject,
  ProvisioningService,
  useAppDataBrowsers,
  type BrowserInstaller,
  type ReadToolVersion,
} from '../provisioning/index.js';
import {
  createSecretStore,
  type SecretPersistence,
  type SecretStore,
} from '../secrets/secret-store.js';
import { shareRunReport } from '../report/share/index.js';
import { createRedactor, type Redactor } from '../security/redactor.js';
import { buildLaunchPreview } from '../trust/launch-preview.js';
import { TrustChangedError, WorkspaceTrustStore } from '../trust/trust-store.js';
import { readWorkspaceSecrets } from '../trust/workspace-secrets.js';
import { normaliseOrigin } from '../network/origin-set.js';
import { OpenApiApprovalStore } from '../openapi/approval-store.js';
import { AuditConsentStore } from '../scanner/audit/consent.js';
import type { AuditConsentCheck } from '../scanner/types.js';
import { ENGINE_VERSION } from '../version.js';
import { createAuditConsentHandlers } from './audit-consent.js';
import { EvidenceFiles } from './evidence-files.js';
import { RunHistory } from './history.js';
import { ProviderService, type ProviderTransportFactory } from './providers.js';
import { VisualReview } from './visual-review.js';

/** The contract methods core answers. `engine.shutdown` is lifecycle and stays with the host. */
export type EngineHandlers = Omit<Required<MethodHandlers>, 'engine.shutdown'>;

type StartRunParams = Parameters<EngineHandlers['engine.run.start']>[0];
type StartRunResult = Awaited<ReturnType<EngineHandlers['engine.run.start']>>;

/** `settings` key of the explicit setting that permits non-loopback attach URLs (SPEC §4.6). */
export const ALLOW_NON_LOOPBACK_SETTING = 'attach.allowNonLoopback';

/**
 * The choice a front end offers when the LLM provider of a run cannot be used (SPEC §3.5):
 * continue without a model (`true`), or stop the run (anything else).
 */
export interface LlmFallbackRequest {
  readonly runId: string;
  /** Why the provider cannot be used; redacted with the run's and the prompts' secrets. */
  readonly message: string;
  /** Time left before the run's deadline when the question was asked. */
  readonly remainingMs: number;
}

/**
 * How a front end decides a run whose model provider cannot be used: a function asked directly,
 * or `'answer'`, the question the front end answers with `engine.run.llmFallback.answer`.
 */
export type LlmFallbackDecision = ((request: LlmFallbackRequest) => Promise<boolean>) | 'answer';

/** A run asks to approve the GET operations of an attached or reused service (SPEC §9.4). */
export interface OpenApiApprovalQuestion extends OpenApiApprovalRequest {
  readonly runId: string;
  /** Time left before the run's deadline when the question was asked. */
  readonly remainingMs: number;
}

/**
 * How a front end answers an OpenAPI approval request: a function returning the approved keys
 * (or `null` to call nothing this run), or `'answer'`, where the run waits for
 * `engine.run.openapiApproval.answer` while its other tests keep running. The question is
 * withdrawn (nothing called, asked again next run) when the run has nothing else left to do.
 */
export type OpenApiApprovalDecision =
  ((question: OpenApiApprovalQuestion) => Promise<readonly string[] | null>) | 'answer';

/** A run asks to authorise active security probes against one loopback origin (SPEC §4.6). */
export interface ProbeAuthorisationQuestion extends ProbeAuthorisationRequest {
  readonly runId: string;
  /** Time left before the run's deadline when the question was asked. */
  readonly remainingMs: number;
}

/**
 * How a front end answers a probe authorisation request: a function returning `true` to
 * authorise the origin for this run only, or `'answer'`, where the run waits for a decline
 * (`engine.run.probeAuthorisation.answer`) or an authorisation the desktop shell sends after its
 * native confirmation (`engine.run.probeAuthorisation.confirm`) while its tests keep running.
 * In-process front ends that should never ask pass nothing. The question is withdrawn
 * (not probed) shortly after PROBING starts, and settled as declined when the run ends.
 */
export type ProbeAuthorisationDecision =
  ((question: ProbeAuthorisationQuestion) => Promise<boolean>) | 'answer';

/** Configuration of the run and workspace-trust methods. */
export interface EngineRunOptions {
  /** Evidence goes to `<dataDir>/runs/<runId>/`. */
  readonly dataDir: string;
  /**
   * Defaults to the real stages over this database (headless Chromium for the browser) with the
   * LLM stage over the stored roles, consents and keys ({@link createEngineRunStages}).
   */
  readonly stages?: RunStages;
  /**
   * Reuse of unidentified listeners and highlighted scripts; default: decline. A highlighted
   * script's name and body arrive redacted with the secrets of every workspace a run was started
   * for (root and package `.env*` files, plus `extraSecrets`).
   */
  readonly confirm?: ConfirmationPort;
  /**
   * Asked once per run whose model provider cannot be used, after the phase event that reports
   * it (`llm.status: 'unavailable'`): `true` continues without a model, anything else
   * stops the run (`cancelled`, with the reason). `'answer'`: the run waits for the front end's
   * `engine.run.llmFallback.answer`, at most until its deadline; without an answer by then it
   * continues without a model and `onLlmFallbackTimeout` is told. Without it the run continues
   * LLM-free and reports why (`summary.llm`, the phase event).
   */
  readonly confirmLlmFallback?: LlmFallbackDecision;
  /** An awaited fallback answer did not come before the run's deadline (a warning). */
  readonly onLlmFallbackTimeout?: (request: LlmFallbackRequest) => void;
  /**
   * OpenAPI operations of an attached or reused service without a stored approval (SPEC §9.4).
   * Default: none is asked and nothing is called; the run reports it and the next run asks again
   * (non-interactive front ends such as the MCP server never wait).
   */
  readonly openApiApproval?: OpenApiApprovalDecision;
  /**
   * Probes of attached or reused loopback origins in Deep runs (SPEC §4.6). Default: none is
   * asked and such origins are not probed (pre-authorise them with `engine.run.startWithProbes`).
   * Nothing is ever stored.
   */
  readonly probeAuthorisation?: ProbeAuthorisationDecision;
  /**
   * When set, every run of this engine probes only these loopback origins, managed ones included
   * (MCP: the `--allow-probes` launch flag). Empty: no run probes anything.
   */
  readonly probeOnly?: readonly string[];
  /** The explicit non-loopback attach setting; default: the `attach.allowNonLoopback` setting. */
  readonly allowNonLoopback?: boolean;
  /** Receives every redacted run event (front ends forward them as `engine.event`). */
  readonly onEvent?: RunEventListener;
  /**
   * Called once per run when it is done: its teardown finished or its deadline passed, and its
   * report is stored. A front end that exits after a run waits for this, not for `run_finished`
   * (which a run whose report could not be sent never emits).
   */
  readonly onRunDone?: (runId: string, summary: RunSummary) => void;
  /** Aborting cancels every active run (engine shutdown). */
  readonly signal?: AbortSignal;
  /** Environment for package-manager resolution. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  readonly workers?: number;
  /** Values masked in addition to the patterns and `.env` values. */
  readonly extraSecrets?: readonly string[];
  /** Budget overrides (tests, tuning). */
  readonly totalMs?: number;
  readonly phaseBudgets?: Partial<PhaseBudgets>;
}

/** Configuration of the provider and test-credential methods (SPEC §3.5, §4.8, §10). */
export interface EngineProviderOptions {
  /**
   * Where API keys and test credentials are kept. Default: the OS keyring (session-only memory
   * without one), created on first use.
   */
  readonly secrets?: SecretStore | (() => Promise<SecretStore>);
  /** Shared with the run redactor so every loaded key and credential is masked. */
  readonly secretSink?: DynamicSecretSet;
  /** HTTP client per provider endpoint; default `SafeHttpClient` pinned to the endpoint. */
  readonly transport?: ProviderTransportFactory;
  readonly machineId?: string;
  /** Monotonic clock in ms (latency, throughput). */
  readonly monotonic?: () => number;
  readonly listTimeoutMs?: number;
  readonly calibrationDeadlineMs?: number;
  readonly idleTimeoutMs?: number;
  /** Id source for custom profiles (tests). */
  readonly newId?: () => string;
}

/** Configuration of the first-run provisioning methods (SPEC §1.2). */
export interface EngineProvisioningOptions {
  /**
   * The app data directory: the browser is downloaded to `<appDataDir>/browsers`, and every
   * Chromium launch in core uses it once it is complete. Default: the runs' `dataDir`.
   */
  readonly appDataDir?: string;
  /** Receives each `engine.provisioning.progress` notification for the front end. */
  readonly onProgress?: (progress: ProvisioningProgressParams) => void;
  /** Folders never searched for host tools, such as the folder of the Node bundled with the app. */
  readonly excludeDirs?: readonly string[];
  /** `PATH`, `PATHEXT` and `PLAYWRIGHT_BROWSERS_PATH`. Default: the runs' `env`, else `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Default: Playwright's own installer for the pinned version (tests pass a fake). */
  readonly installer?: BrowserInstaller;
  readonly readVersion?: ReadToolVersion;
  readonly progressIntervalMs?: number;
  readonly newId?: () => string;
  /** Refuse a managed run start with `node_missing` when Node is not on the host. Default true. */
  readonly checkNode?: boolean;
  /** Aborting stops a running download. Default: the runs' `signal`. */
  readonly signal?: AbortSignal;
}

export interface EngineHandlerOptions {
  /** The open, migrated database the engine serves from. */
  readonly db: DatabaseService;
  /** Defaults to {@link ENGINE_VERSION}. */
  readonly engineVersion?: string;
  /** Clock for `receivedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Run and workspace-trust methods; without it they answer with an error. */
  readonly runs?: EngineRunOptions;
  /** Provider and test-credential methods; defaults apply when omitted. */
  readonly providers?: EngineProviderOptions;
  /**
   * First-run provisioning methods; they answer with an error when no app data directory is
   * known (neither `appDataDir` nor `runs.dataDir`).
   */
  readonly provisioning?: EngineProvisioningOptions;
}

function secretsSource(secrets: EngineProviderOptions['secrets']): () => Promise<SecretStore> {
  if (typeof secrets === 'function') {
    let store: Promise<SecretStore> | undefined;
    return () => (store ??= secrets());
  }
  if (secrets !== undefined) return () => Promise.resolve(secrets);
  let store: Promise<SecretStore> | undefined;
  return () => (store ??= createSecretStore());
}

export interface EngineRunStagesOptions {
  readonly db: DatabaseService;
  /** The engine's keyring; opened on the first key lookup of a configured role only. */
  readonly secrets: () => Promise<SecretStore>;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Dependency-audit consents granted through `engine.audit.consent.grant` (SPEC §11.3). Default:
   * the stored ones in this database. A run never asks; without a consent nothing is spawned.
   */
  readonly auditConsents?: AuditConsentCheck;
}

/**
 * The test credentials stored through `engine.auth.credentials.*`, read from the keyring (or the
 * session-only store without one) when a run loads them, not when the stages are built.
 */
function storedCredentials(secrets: () => Promise<SecretStore>): TestCredentialSource {
  let store: TestCredentialStore | undefined;
  return {
    async load() {
      store ??= new TestCredentialStore(await secrets());
      return store.load();
    },
    // Before the first load nothing is known: session-only, so nothing derived is written.
    get persistence(): SecretPersistence {
      return store?.persistence ?? 'session';
    },
  };
}

/**
 * The stages of a desktop run: the real ones over this database, with planning and generation by
 * the roles, consents and keys stored through `engine.providers.*` (SPEC §3.5, §4.8), and
 * AuthBootstrap over the stored test credentials (SPEC §3.3, §10), and the scanner with the stored
 * dependency-audit consents (SPEC §4.7, §11.3).
 */
export function createEngineRunStages(options: EngineRunStagesOptions): RunStages {
  const { db, secrets, env } = options;
  return createDefaultStages({
    db,
    ...(env === undefined ? {} : { env }),
    llm: createStoredLlmStage({ db, secrets }),
    auth: { credentials: storedCredentials(secrets) },
    scanner: {
      auditConsents: options.auditConsents ?? new AuditConsentStore(new DbSettingsStore(db)),
    },
  });
}

function unavailable(): Promise<never> {
  return Promise.reject(new Error('runs are not available in this engine'));
}

/**
 * Builds the core-level JSON-RPC handlers. `engine.ping` reads the database, so a successful ping
 * proves the engine reached core and that core can read its migrated schema.
 */
export function createEngineHandlers(options: EngineHandlerOptions): EngineHandlers {
  const { db, runs } = options;
  const engineVersion = options.engineVersion ?? ENGINE_VERSION;
  const now = options.now ?? Date.now;
  const schemaProbe = db.sqlite.prepare('SELECT count(*) AS n FROM "__drizzle_migrations"');
  const trust = new WorkspaceTrustStore(db);
  // Secrets a prompt must not show: configured ones, plus those of every workspace a run was
  // started for. Over-redacting a prompt is harmless; the raw script still runs unchanged.
  const promptSecrets = new Set<string>(runs?.extraSecrets ?? []);
  const promptRedactor = () => createRedactor({ dynamicSecrets: [...promptSecrets] });
  const providerOptions = options.providers ?? {};
  const secrets = secretsSource(providerOptions.secrets);
  // Runs waiting for `engine.run.llmFallback.answer`, by run id.
  const fallbackAnswers = new Map<string, (proceed: boolean) => void>();
  const awaitFallbackAnswer = (request: LlmFallbackRequest): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const settle = (proceed: boolean): void => {
        clearTimeout(timer);
        fallbackAnswers.delete(request.runId);
        resolve(proceed);
      };
      // No answer before the run's deadline: continue without a model, with a warning.
      const timer = setTimeout(() => {
        settle(true);
        runs?.onLlmFallbackTimeout?.(request);
      }, request.remainingMs);
      fallbackAnswers.set(request.runId, settle);
    });
  // Runs waiting for `engine.run.openapiApproval.answer`, by run id and origin.
  const openApiAnswers = new Map<string, (operations: readonly string[] | null) => boolean>();
  const answerKey = (runId: string, origin: string): string => `${runId}\n${origin}`;
  const awaitOpenApiAnswer = (question: OpenApiApprovalQuestion, signal: AbortSignal) =>
    new Promise<readonly string[] | null>((resolve) => {
      if (signal.aborted) {
        resolve(null);
        return;
      }
      const key = answerKey(question.runId, question.origin);
      const eligible = eligibleOpenApiKeys(question);
      const settle = (operations: readonly string[] | null): void => {
        signal.removeEventListener('abort', onAbort);
        openApiAnswers.delete(key);
        resolve(operations);
      };
      const onAbort = (): void => {
        settle(null);
      };
      openApiAnswers.get(key)?.(null);
      openApiAnswers.set(key, (operations) => {
        if (signal.aborted || operations?.some((operation) => !eligible.has(operation)) === true) {
          return false;
        }
        settle(operations);
        return true;
      });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  // Runs waiting for `engine.run.probeAuthorisation.answer`, by run id and origin. Each question
  // takes exactly one answer; a withdrawn or settled one is gone.
  const probeAnswers = new Map<string, (authorise: boolean) => void>();
  // The open questions themselves, by the same key, for the shell's native confirmation.
  const probeQuestions = new Map<string, ProbeAuthorisationQuestion>();
  const awaitProbeAnswer = (question: ProbeAuthorisationQuestion, signal: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      const key = answerKey(question.runId, question.origin);
      const settle = (authorise: boolean): void => {
        signal.removeEventListener('abort', onAbort);
        if (probeAnswers.get(key) === settle) {
          probeAnswers.delete(key);
          probeQuestions.delete(key);
        }
        resolve(authorise);
      };
      const onAbort = (): void => {
        settle(false);
      };
      probeAnswers.get(key)?.(false);
      probeAnswers.set(key, settle);
      probeQuestions.set(key, question);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  const provisioning = createProvisioning(db, options.provisioning ?? {}, runs, now);
  const openApiApprovals = new OpenApiApprovalStore(db, now);
  const visual =
    runs === undefined ? undefined : new VisualReview({ db, dataDir: runs.dataDir, now });
  const orchestrator =
    runs === undefined
      ? undefined
      : createOrchestrator(
          db,
          trust,
          runs,
          promptRedactor,
          () =>
            createEngineRunStages({
              db,
              secrets,
              ...(runs.env === undefined ? {} : { env: runs.env }),
            }),
          provisioning === undefined || options.provisioning?.checkNode === false
            ? undefined
            : (root) => provisioning.nodeAvailable(root),
        );
  const providers = new ProviderService({
    settings: new DbSettingsStore(db),
    secrets,
    calibrationCache: new DbCalibrationCache(db),
    secretSink: providerOptions.secretSink ?? new DynamicSecretSet(),
    now,
    ...(providerOptions.transport === undefined ? {} : { transport: providerOptions.transport }),
    ...(providerOptions.machineId === undefined ? {} : { machineId: providerOptions.machineId }),
    ...(providerOptions.monotonic === undefined ? {} : { monotonic: providerOptions.monotonic }),
    ...(providerOptions.listTimeoutMs === undefined
      ? {}
      : { listTimeoutMs: providerOptions.listTimeoutMs }),
    ...(providerOptions.calibrationDeadlineMs === undefined
      ? {}
      : { calibrationDeadlineMs: providerOptions.calibrationDeadlineMs }),
    ...(providerOptions.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: providerOptions.idleTimeoutMs }),
    ...(providerOptions.newId === undefined ? {} : { newId: providerOptions.newId }),
  });
  const auditHandlers = createAuditConsentHandlers({
    settings: new DbSettingsStore(db),
    trust,
    now,
    ...(runs?.env === undefined ? {} : { env: runs.env }),
    redact: (text) => promptRedactor().redact(text),
  });
  const credentials = async () => new TestCredentialStore(await secrets(), providers.secretSink);
  // History responses are redacted again with every secret the engine knows: the prompts' ones
  // and each loaded provider key or test credential.
  const historyRedactor = (): Redactor =>
    createRedactor({ dynamicSecrets: [...promptSecrets, ...providers.secretSink.values()] });
  const history = new RunHistory({
    db,
    engineVersion,
    now,
    redactor: historyRedactor,
    ...(runs === undefined ? {} : { files: new EvidenceFiles(runs.dataDir) }),
  });

  const allowNonLoopback = (): boolean => {
    const row = db.db
      .select({ value: settings.valueJson })
      .from(settings)
      .where(eq(settings.key, ALLOW_NON_LOOPBACK_SETTING))
      .get();
    return runs?.allowNonLoopback ?? row?.value === 'true';
  };

  const trustStatus = async (path: string) => {
    const paths = await PathPolicy.create(path);
    const redactor = createRedactor({
      dynamicSecrets: [...(runs?.extraSecrets ?? []), ...(await readWorkspaceSecrets(paths))],
    });
    return trust.status(paths, {
      redact: (text) => redactor.redact(text),
      preview: (policy) =>
        buildLaunchPreview(policy, { db, ...(runs?.env === undefined ? {} : { env: runs.env }) }),
    });
  };

  /** Settles the pending probe question of `origin` in run `runId`, once. */
  function answerProbeQuestion(
    runId: string,
    origin: string,
    authorise: boolean,
  ): Promise<{ accepted: boolean }> {
    if (orchestrator === undefined) return unavailable();
    let canonical: string;
    try {
      // The same origin rules as the request: only a loopback origin can be pending.
      canonical = normaliseProbeOrigin(origin);
    } catch {
      return Promise.resolve({ accepted: false });
    }
    const key = answerKey(runId, canonical);
    const settle = probeAnswers.get(key);
    if (settle === undefined) return Promise.resolve({ accepted: false });
    // One answer per question: a repeated answer finds nothing pending.
    probeAnswers.delete(key);
    probeQuestions.delete(key);
    recordProbeDecision(runId, canonical, authorise);
    settle(authorise);
    return Promise.resolve({ accepted: true });
  }

  /**
   * Appends a probe authorisation decision to the consent history. Recording never changes the
   * run: a failed append (for example during shutdown) leaves the decision itself in force.
   */
  function recordProbeDecision(runId: string, origin: string, granted: boolean): void {
    try {
      recordConsent(db, {
        kind: 'probe_authorisation',
        decision: granted ? 'granted' : 'declined',
        origin,
        runId,
      });
    } catch {
      // The history is an audit trail of decisions; the decision has already been taken.
    }
  }

  /** Starts a run; `probeOrigins` only from the shell-only and in-process start. */
  async function startRun(
    params: StartRunParams,
    probeOrigins: readonly string[],
  ): Promise<StartRunResult> {
    const { target, mode, confirmNonLoopback, probeDeclined } = params;
    if (orchestrator === undefined) return unavailable();
    // Every probe origin, granted or declined, must be a loopback origin before anything starts.
    const authorised: string[] = [];
    const declined: string[] = [];
    for (const [entries, into] of [
      [probeOrigins, authorised],
      [probeDeclined ?? [], declined],
    ] as const) {
      for (const entry of entries) {
        try {
          into.push(normaliseProbeOrigin(entry));
        } catch (error) {
          return {
            ok: false as const,
            code: 'invalid_target' as const,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }
    if (target.projectPath !== undefined) {
      try {
        const paths = await PathPolicy.create(target.projectPath);
        for (const secret of await readWorkspaceSecrets(paths)) promptSecrets.add(secret);
      } catch {
        // An unusable folder is refused by the orchestrator below.
      }
    }
    // The fallback question names its run; the id exists once the run was accepted.
    let accepted: (runId: string) => void = () => undefined;
    const runId = new Promise<string>((resolve) => {
      accepted = resolve;
    });
    const askFallback = runs?.confirmLlmFallback;
    const askOpenApi = runs?.openApiApproval;
    const askProbes = runs?.probeAuthorisation;
    try {
      const handle = await orchestrator.start(
        {
          target,
          mode,
          allowNonLoopback: allowNonLoopback(),
          ...(authorised.length === 0 ? {} : { probeOrigins: authorised }),
          ...(declined.length === 0 ? {} : { probeDeclined: declined }),
          ...(runs?.probeOnly === undefined ? {} : { probeOnly: [...runs.probeOnly] }),
        },
        undefined,
        // Trust is granted only through engine.workspace.trust, after the prompt.
        {
          confirmTrust: () => Promise.resolve(false),
          confirmNonLoopback: () => Promise.resolve(confirmNonLoopback === true),
          ...(askFallback === undefined
            ? {}
            : {
                // The run redacted the message with its secrets; mask the prompts' ones too.
                confirmLlmFallback: async (message: string, remainingMs: number) => {
                  const request: LlmFallbackRequest = {
                    runId: await runId,
                    message: promptRedactor().redact(message),
                    remainingMs,
                  };
                  return askFallback === 'answer'
                    ? awaitFallbackAnswer(request)
                    : askFallback(request);
                },
              }),
          ...(askOpenApi === undefined
            ? {}
            : {
                approveOpenApi: (request, remainingMs, { runId, signal }) => {
                  const question: OpenApiApprovalQuestion = { ...request, runId, remainingMs };
                  return askOpenApi === 'answer'
                    ? awaitOpenApiAnswer(question, signal)
                    : askOpenApi(question);
                },
              }),
          ...(askProbes === undefined
            ? {}
            : {
                authoriseProbes: async (request, remainingMs, { runId, signal }) => {
                  const question: ProbeAuthorisationQuestion = { ...request, runId, remainingMs };
                  if (askProbes === 'answer') return awaitProbeAnswer(question, signal);
                  // Answers through the method are recorded where they arrive.
                  const answer: unknown = await askProbes(question);
                  recordProbeDecision(runId, request.origin, answer === true);
                  return answer === true;
                },
              }),
        },
      );
      accepted(handle.runId);
      // Grants and declines decided before the run (desktop confirmation, --allow-probes).
      for (const origin of authorised) recordProbeDecision(handle.runId, origin, true);
      for (const origin of declined) recordProbeDecision(handle.runId, origin, false);
      const { onRunDone } = runs ?? {};
      void handle.done.then((summary) => {
        // A question still open when the run ended is dropped.
        fallbackAnswers.get(handle.runId)?.(false);
        for (const [key, settle] of [...openApiAnswers]) {
          if (key.startsWith(`${handle.runId}\n`)) settle(null);
        }
        for (const [key, settle] of [...probeAnswers]) {
          if (key.startsWith(`${handle.runId}\n`)) settle(false);
        }
        onRunDone?.(handle.runId, summary);
      });
      return { ok: true as const, runId: handle.runId };
    } catch (error) {
      if (error instanceof RunRefusedError) {
        return { ok: false as const, code: error.code, message: error.message };
      }
      throw error;
    }
  }

  return {
    'engine.ping': ({ message }) => {
      const receivedAt = now();
      try {
        const { n } = schemaProbe.get() as { n: number };
        if (n < 1) throw new Error('the database has no applied migrations');
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return Promise.resolve({ message, engineVersion, receivedAt });
    },

    'engine.run.start': (params) => startRun(params, []),

    // Probe grants never come from the renderer (SPEC §4.3): the desktop shell calls this after
    // its native confirmation, the CLI and MCP with their launch flags.
    'engine.run.startWithProbes': ({ probeOrigins, ...params }) => startRun(params, probeOrigins),

    'engine.run.cancel': ({ runId }) => {
      if (orchestrator === undefined) return unavailable();
      return Promise.resolve({ cancelled: orchestrator.cancel(runId) });
    },

    'engine.run.llmFallback.answer': ({ runId, proceed }) => {
      if (orchestrator === undefined) return unavailable();
      const settle = fallbackAnswers.get(runId);
      settle?.(proceed);
      return Promise.resolve({ accepted: settle !== undefined });
    },

    'engine.run.openapiApproval.answer': ({ runId, origin, operations }) => {
      if (orchestrator === undefined) return unavailable();
      let key: string;
      try {
        key = answerKey(runId, normaliseOrigin(origin));
      } catch {
        return Promise.resolve({ accepted: false });
      }
      const settle = openApiAnswers.get(key);
      return Promise.resolve({ accepted: settle?.(operations) ?? false });
    },

    // The renderer can only decline; an authorisation arrives through the shell-only method.
    'engine.run.probeAuthorisation.answer': ({ runId, origin, authorise }) =>
      answerProbeQuestion(runId, origin, authorise),

    'engine.run.probeAuthorisation.pending': ({ runId, origin }) => {
      if (orchestrator === undefined) return unavailable();
      let key: string;
      try {
        key = answerKey(runId, normaliseProbeOrigin(origin));
      } catch {
        return Promise.resolve({ request: null });
      }
      return Promise.resolve({ request: probeQuestions.get(key) ?? null });
    },

    'engine.run.probeAuthorisation.confirm': ({ runId, origin }) =>
      answerProbeQuestion(runId, origin, true),

    'engine.openapi.approvals.list': ({ projectId }) =>
      Promise.resolve().then(() => ({
        approvals: openApiApprovals.list(projectId).map((approval) => ({
          ...approval,
          operations: [...approval.operations],
        })),
      })),
    'engine.openapi.approvals.set': ({ projectId, origin, operations }) =>
      Promise.resolve().then(() =>
        db.db.transaction(
          () => {
            const current = openApiApprovals.get(projectId, origin);
            const approved = new Set(current?.operations);
            if (current === null || operations.some((operation) => !approved.has(operation))) {
              throw new Error('Only operations in a stored approval can be retained');
            }
            const approval = openApiApprovals.set(projectId, origin, operations);
            return { ...approval, operations: [...approval.operations] };
          },
          { behavior: 'immediate' },
        ),
      ),
    'engine.openapi.approvals.clear': ({ projectId, origin }) =>
      Promise.resolve().then(() => ({ cleared: openApiApprovals.clear(projectId, origin) })),

    'engine.visual.approve': (params) =>
      visual === undefined ? unavailable() : visual.approve(params),
    'engine.visual.images': (params) =>
      visual === undefined ? unavailable() : visual.images(params),

    'engine.workspace.trustStatus': ({ path }) => {
      if (orchestrator === undefined) return unavailable();
      return trustStatus(path);
    },

    'engine.workspace.trust': async ({ path, canonicalPath, scriptsHash, lockfileHash }) => {
      if (orchestrator === undefined) return unavailable();
      try {
        await trust.grant(path, { scriptsHash, lockfileHash, canonicalPath });
      } catch (error) {
        // The folder changed since the prompt: record nothing and show the fresh status.
        if (!(error instanceof TrustChangedError)) throw error;
      }
      return trustStatus(path);
    },

    'engine.providers.list': async () => ({ profiles: await providers.list() }),
    'engine.providers.save': (draft) => providers.save(draft),
    'engine.providers.setKey': ({ profileId, key, origin }) =>
      providers.setKey(profileId, key, origin),
    'engine.providers.removeKey': ({ profileId }) => providers.removeKey(profileId),
    'engine.providers.models': async ({ profileId }) => ({
      models: await providers.models(profileId),
    }),
    'engine.providers.test': ({ profileId, model }) => providers.test(profileId, model),
    'engine.providers.roles.get': () => providers.roles(),
    'engine.providers.roles.set': (roles) => providers.setRoles(roles),
    'engine.providers.consent.status': ({ origin }) =>
      Promise.resolve(providers.consentStatus(origin)),
    'engine.providers.consent.grant': ({ origin }) =>
      Promise.resolve().then(() => providers.grantConsent(origin)),
    'engine.providers.consent.revoke': ({ origin }) =>
      Promise.resolve().then(() => providers.revokeConsent(origin)),
    'engine.providers.recalibrate': ({ profileId, model }) =>
      providers.recalibrate(profileId, model),
    'engine.providers.calibration.get': ({ profileId, model }) =>
      Promise.resolve().then(() => providers.calibration(profileId, model)),

    ...auditHandlers,

    'engine.auth.credentials.get': async () => (await credentials()).status(),
    'engine.auth.credentials.set': async ({ username, password }) =>
      (await credentials()).set({ username, password }),
    'engine.auth.credentials.clear': async () => (await credentials()).clear(),

    'engine.runs.list': ({ projectId, limit, cursor }) =>
      Promise.resolve().then(() => history.listRuns({ projectId, limit, cursor })),
    'engine.runs.get': ({ runId }) => Promise.resolve().then(() => history.getRun(runId)),
    'engine.runs.diff': ({ before, after }) =>
      Promise.resolve().then(() => history.diff(before, after)),
    'engine.runs.export': ({ runId }) => Promise.resolve().then(() => history.export(runId)),
    'engine.findings.list': ({ runId }) =>
      Promise.resolve().then(() => history.listFindings(runId)),
    'engine.bundle.get': ({ resultId }) => history.bundle(resultId),
    'engine.evidence.read': ({ runId, evidenceId }) => history.readEvidence(runId, evidenceId),
    'engine.heals.list': ({ projectId }) =>
      Promise.resolve().then(() => history.listHeals(projectId)),
    'engine.heals.approve': ({ healId }) =>
      Promise.resolve().then(() => history.approveHeal(healId)),
    'engine.heals.reject': ({ healId }) => Promise.resolve().then(() => history.rejectHeal(healId)),
    'engine.provisioning.status': () =>
      provisioning === undefined ? provisioningUnavailable() : provisioning.status(),
    'engine.provisioning.browser.install': () =>
      provisioning === undefined ? provisioningUnavailable() : provisioning.install(),
    'engine.provisioning.browser.cancel': ({ downloadId }) =>
      provisioning === undefined ? provisioningUnavailable() : provisioning.cancel(downloadId),
    // Consent history (SPEC §4.9): read-only; entries are appended by the decisions themselves.
    'engine.consentHistory.list': (params) =>
      Promise.resolve().then(() => listConsentHistory(db, params)),
    // Report sharing (SPEC §9.8): the redacted HTML + JSON bundle, never logs or evidence files.
    'engine.runs.share': (params) =>
      shareRunReport(db, params, {
        redactor: historyRedactor(),
        engineVersion,
        now: now(),
        dataDir: runs?.dataDir,
      }),
  };
}

function provisioningUnavailable(): Promise<never> {
  return Promise.reject(new Error('provisioning is not available in this engine'));
}

/**
 * The provisioning service over the app data directory, and that directory's browser install
 * for every Chromium launch in core. No known workspace is ever searched for host tools.
 */
function createProvisioning(
  db: DatabaseService,
  options: EngineProvisioningOptions,
  runs: EngineRunOptions | undefined,
  now: () => number,
): ProvisioningService | undefined {
  const appDataDir = options.appDataDir ?? runs?.dataDir;
  if (appDataDir === undefined) return undefined;
  // Every folder the engine has seen as a workspace, trusted or not: an untrusted or revoked
  // folder's shims must never run either, and an app data directory in one is not trusted.
  const knownWorkspaces = (): string[] => [
    ...db.db
      .select({ path: workspaceTrust.canonicalPath })
      .from(workspaceTrust)
      .all()
      .map((row) => row.path),
    ...db.db
      .select({ path: projects.path })
      .from(projects)
      .all()
      .map((row) => row.path),
  ];
  // A browser build in a data directory inside a project could be planted: never launched.
  const appDataInProject = appDataDirInsideProject(appDataDir, knownWorkspaces());
  useAppDataBrowsers(appDataInProject ? undefined : appDataDir);
  const env = options.env ?? runs?.env;
  // The Node bundled with the desktop app is never reported as the host's Node.
  const bundledDir = bundledRuntimeDir();
  const bundledFolder = bundledDir === undefined ? [] : [bundledDir];
  const service = new ProvisioningService({
    appDataDir,
    now,
    workspaceRoots: knownWorkspaces,
    appDataInProject,
    ...(env === undefined ? {} : { env }),
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    excludeDirs: [...(options.excludeDirs ?? []), ...bundledFolder],
    ...(options.installer === undefined ? {} : { installer: options.installer }),
    ...(options.readVersion === undefined ? {} : { readVersion: options.readVersion }),
    ...(options.newId === undefined ? {} : { newId: options.newId }),
    ...(options.progressIntervalMs === undefined
      ? {}
      : { progressIntervalMs: options.progressIntervalMs }),
  });
  (options.signal ?? runs?.signal)?.addEventListener(
    'abort',
    () => {
      void service.close();
    },
    { once: true },
  );
  // Leftovers of a download interrupted by a crash or a kill, unless another engine is downloading.
  void service.sweep();
  return service;
}

/** Hands a front end's confirmation port only redacted text to display. */
function redactingConfirm(port: ConfirmationPort, redactor: () => Redactor): ConfirmationPort {
  return {
    confirm(request) {
      if (request.kind !== 'risky-script') return port.confirm(request);
      const shown = redactor();
      return port.confirm({
        ...request,
        script: shown.redact(request.script),
        body: shown.redact(request.body),
      });
    },
  };
}

function createOrchestrator(
  db: DatabaseService,
  trust: WorkspaceTrustStore,
  runs: EngineRunOptions,
  promptRedactor: () => Redactor,
  defaultStages: () => RunStages,
  hostNode: ((projectRoot: string) => Promise<boolean>) | undefined,
): RunOrchestrator {
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: runs.dataDir,
    trust,
    stages: runs.stages ?? defaultStages(),
    ...(runs.confirm === undefined
      ? {}
      : { prompts: { confirm: redactingConfirm(runs.confirm, promptRedactor) } }),
    ...(runs.workers === undefined ? {} : { workers: runs.workers }),
    ...(runs.extraSecrets === undefined ? {} : { extraSecrets: runs.extraSecrets }),
    ...(runs.totalMs === undefined ? {} : { totalMs: runs.totalMs }),
    ...(runs.phaseBudgets === undefined ? {} : { phaseBudgets: runs.phaseBudgets }),
    ...(hostNode === undefined ? {} : { hostNode }),
  });
  if (runs.onEvent !== undefined) orchestrator.onEvent(runs.onEvent);
  runs.signal?.addEventListener(
    'abort',
    () => {
      void orchestrator.cancelAll();
    },
    { once: true },
  );
  return orchestrator;
}
