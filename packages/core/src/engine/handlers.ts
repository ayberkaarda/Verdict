import { eq } from 'drizzle-orm';
import type { MethodHandlers, RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../db/database.js';
import { settings } from '../db/schema.js';
import type { PhaseBudgets } from '../orchestrator/budgets.js';
import {
  RunOrchestrator,
  RunRefusedError,
  type RunEventListener,
} from '../orchestrator/run-orchestrator.js';
import { createDefaultStages, type RunStages } from '../orchestrator/stages.js';
import type { ConfirmationPort } from '../policy/confirmation.js';
import { PathPolicy } from '../policy/path-policy.js';
import { createRedactor, type Redactor } from '../security/redactor.js';
import { buildLaunchPreview } from '../trust/launch-preview.js';
import { TrustChangedError, WorkspaceTrustStore } from '../trust/trust-store.js';
import { readWorkspaceSecrets } from '../trust/workspace-secrets.js';
import { ENGINE_VERSION } from '../version.js';

/** The contract methods core answers. `engine.shutdown` is lifecycle and stays with the host. */
export type EngineHandlers = Omit<Required<MethodHandlers>, 'engine.shutdown'>;

/** `settings` key of the explicit setting that permits non-loopback attach URLs (SPEC §4.6). */
export const ALLOW_NON_LOOPBACK_SETTING = 'attach.allowNonLoopback';

/** Configuration of the run and workspace-trust methods. */
export interface EngineRunOptions {
  /** Evidence goes to `<dataDir>/runs/<runId>/`. */
  readonly dataDir: string;
  /** Defaults to the real stages over this database (headless Chromium for the browser). */
  readonly stages?: RunStages;
  /**
   * Reuse of unidentified listeners and highlighted scripts; default: decline. A highlighted
   * script's name and body arrive redacted with the secrets of every workspace a run was started
   * for (root and package `.env*` files, plus `extraSecrets`).
   */
  readonly confirm?: ConfirmationPort;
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

export interface EngineHandlerOptions {
  /** The open, migrated database the engine serves from. */
  readonly db: DatabaseService;
  /** Defaults to {@link ENGINE_VERSION}. */
  readonly engineVersion?: string;
  /** Clock for `receivedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Run and workspace-trust methods; without it they answer with an error. */
  readonly runs?: EngineRunOptions;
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
  const orchestrator =
    runs === undefined ? undefined : createOrchestrator(db, trust, runs, promptRedactor);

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

    'engine.run.start': async ({ target, mode, confirmNonLoopback }) => {
      if (orchestrator === undefined) return unavailable();
      if (target.projectPath !== undefined) {
        try {
          const paths = await PathPolicy.create(target.projectPath);
          for (const secret of await readWorkspaceSecrets(paths)) promptSecrets.add(secret);
        } catch {
          // An unusable folder is refused by the orchestrator below.
        }
      }
      try {
        const handle = await orchestrator.start(
          { target, mode, allowNonLoopback: allowNonLoopback() },
          undefined,
          // Trust is granted only through engine.workspace.trust, after the prompt.
          {
            confirmTrust: () => Promise.resolve(false),
            confirmNonLoopback: () => Promise.resolve(confirmNonLoopback === true),
          },
        );
        const { onRunDone } = runs ?? {};
        if (onRunDone !== undefined) {
          void handle.done.then((summary) => {
            onRunDone(handle.runId, summary);
          });
        }
        return { ok: true as const, runId: handle.runId };
      } catch (error) {
        if (error instanceof RunRefusedError) {
          return { ok: false as const, code: error.code, message: error.message };
        }
        throw error;
      }
    },

    'engine.run.cancel': ({ runId }) => {
      if (orchestrator === undefined) return unavailable();
      return Promise.resolve({ cancelled: orchestrator.cancel(runId) });
    },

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
  };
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
): RunOrchestrator {
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: runs.dataDir,
    trust,
    stages:
      runs.stages ??
      createDefaultStages({ db, ...(runs.env === undefined ? {} : { env: runs.env }) }),
    ...(runs.confirm === undefined
      ? {}
      : { prompts: { confirm: redactingConfirm(runs.confirm, promptRedactor) } }),
    ...(runs.workers === undefined ? {} : { workers: runs.workers }),
    ...(runs.extraSecrets === undefined ? {} : { extraSecrets: runs.extraSecrets }),
    ...(runs.totalMs === undefined ? {} : { totalMs: runs.totalMs }),
    ...(runs.phaseBudgets === undefined ? {} : { phaseBudgets: runs.phaseBudgets }),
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
