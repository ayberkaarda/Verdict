import type { AuditConsentInfo, AuditStatus } from './audit-types';
import { engineCall, engineCallUnchecked, onEngineEvent } from './client';
import {
  type RunEventEnvelope,
  type RunStartParams,
  type RunStartResult,
  type WorkspaceTrustStatus,
  parseRunNotification,
} from './run-events';

/**
 * Everything the screens need from the engine to start, follow and cancel a run. The desktop
 * app uses the engine through the shell; the headless preview and tests use the demo backend
 * (`src/dev/demo-backend.ts`), which plays a recorded event stream.
 */
export interface RunBackend {
  readonly kind: 'engine' | 'demo';
  /** The folder picker; `null` when the user dismissed it. */
  pickFolder(): Promise<string | null>;
  trustStatus(path: string): Promise<WorkspaceTrustStatus>;
  /**
   * Records trust for the folder the prompt showed. Returns the fresh status: not `trusted` when
   * the folder changed since the prompt was built, so the prompt is shown again.
   */
  trust(shown: WorkspaceTrustStatus): Promise<WorkspaceTrustStatus>;
  startRun(params: RunStartParams): Promise<RunStartResult>;
  cancelRun(runId: string): Promise<void>;
  /**
   * Answers the run's "model unreachable" question: `true` continues without a model, `false`
   * stops the run. Resolves `false` when the run was not waiting for an answer.
   */
  answerLlmFallback(runId: string, proceed: boolean): Promise<boolean>;
  /**
   * Answers a run's OpenAPI approval request (SPEC §9.4): the approved `GET /path` keys of
   * `origin`, stored for the project, or `null` to skip them for this run (asked again next run).
   * Resolves `false` when the run no longer waits for that origin.
   */
  answerOpenApiApproval(
    runId: string,
    origin: string,
    operations: readonly string[] | null,
  ): Promise<boolean>;
  /**
   * Answers a run's probe authorisation request (SPEC §4.6) for exactly `origin` of `runId`:
   * `true` lets this run probe it, `false` declines. Nothing is stored. Resolves `false` when the
   * run no longer waits for that origin (answered, withdrawn or finished).
   */
  answerProbeAuthorisation(runId: string, origin: string, authorise: boolean): Promise<boolean>;
  /**
   * The dependency audit of a project folder (SPEC §4.4, §11.3): package manager, lockfile, the
   * registry it would contact and whether that exact origin is consented. Contacts nothing.
   */
  auditStatus(path: string): Promise<AuditStatus>;
  /**
   * Records consent for the registry origin the dialog showed. `path` is the folder the dialog
   * was opened for and `shown` the status it displayed: the engine checks that `path` still
   * resolves to `shown.canonicalPath`. Returns the fresh status: not `consented` when the folder
   * or its registry changed since the dialog was built.
   */
  grantAudit(path: string, shown: AuditStatus): Promise<AuditStatus>;
  /** Forgets the folder's audit consent; resolves whether one was stored. */
  revokeAudit(path: string): Promise<boolean>;
  /** Every stored audit consent, for Settings. */
  listAuditConsents(): Promise<AuditConsentInfo[]>;
  /** Subscribes to run events of every run; returns the unsubscribe function. */
  onRunEvent(handler: (envelope: RunEventEnvelope) => void): () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// The engine validates every result against the shared contract before it replies; these checks
// only make sure the renderer talks to an engine that knows the method.

function readStartResult(value: unknown): RunStartResult {
  if (isRecord(value) && value['ok'] === true && typeof value['runId'] === 'string') {
    return { ok: true, runId: value['runId'] };
  }
  if (isRecord(value) && value['ok'] === false && typeof value['message'] === 'string') {
    return value as unknown as RunStartResult;
  }
  throw new Error('The engine did not start the run.');
}

function readTrustStatus(value: unknown): WorkspaceTrustStatus {
  if (
    !isRecord(value) ||
    typeof value['canonicalPath'] !== 'string' ||
    typeof value['state'] !== 'string' ||
    !Array.isArray(value['scripts'])
  ) {
    throw new Error('The engine returned no trust status.');
  }
  return value as unknown as WorkspaceTrustStatus;
}

/** The engine behind the desktop shell. */
export function createEngineBackend(): RunBackend {
  return {
    kind: 'engine',
    async pickFolder() {
      const { path } = await engineCall('shell.pickFolder', { title: 'Choose a project folder' });
      return path;
    },
    async trustStatus(path) {
      return readTrustStatus(await engineCallUnchecked('engine.workspace.trustStatus', { path }));
    },
    async trust(shown) {
      return readTrustStatus(
        await engineCallUnchecked('engine.workspace.trust', {
          path: shown.canonicalPath,
          canonicalPath: shown.canonicalPath,
          scriptsHash: shown.scriptsHash,
          lockfileHash: shown.lockfileHash,
        }),
      );
    },
    async startRun(params) {
      return readStartResult(await engineCallUnchecked('engine.run.start', params));
    },
    async cancelRun(runId) {
      await engineCallUnchecked('engine.run.cancel', { runId });
    },
    async answerLlmFallback(runId, proceed) {
      const { accepted } = await engineCall('engine.run.llmFallback.answer', { runId, proceed });
      return accepted;
    },
    async answerOpenApiApproval(runId, origin, operations) {
      const { accepted } = await engineCall('engine.run.openapiApproval.answer', {
        runId,
        origin,
        operations: operations === null ? null : [...operations],
      });
      return accepted;
    },
    async answerProbeAuthorisation(runId, origin, authorise) {
      const { accepted } = await engineCall('engine.run.probeAuthorisation.answer', {
        runId,
        origin,
        authorise,
      });
      return accepted;
    },
    async auditStatus(path) {
      return engineCall('engine.audit.status', { path });
    },
    async grantAudit(path, shown) {
      if (shown.registry === null) {
        throw new Error('No registry was resolved for this folder.');
      }
      return engineCall('engine.audit.consent.grant', {
        path,
        canonicalPath: shown.canonicalPath,
        registryOrigin: shown.registry.origin,
      });
    },
    async revokeAudit(path) {
      return (await engineCall('engine.audit.consent.revoke', { path })).revoked;
    },
    async listAuditConsents() {
      return (await engineCall('engine.audit.consents.list', {})).consents;
    },
    onRunEvent(handler) {
      let stopped = false;
      let unlisten: (() => void) | undefined;
      onEngineEvent((notification) => {
        const envelope = parseRunNotification(notification.method, notification.params);
        if (envelope !== undefined) {
          handler(envelope);
        }
      }).then(
        (stop) => {
          if (stopped) {
            stop();
          } else {
            unlisten = stop;
          }
        },
        () => {
          // Outside the shell there is no event bridge.
        },
      );
      return () => {
        stopped = true;
        unlisten?.();
      };
    },
  };
}

/** Whether the renderer runs inside the desktop shell. */
export function inDesktopShell(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}
