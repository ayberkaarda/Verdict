import {
  type BrowserInstallResult,
  type ConsentHistoryEntry,
  type ConsentHistoryKind,
  PROVISIONING_PROGRESS_METHOD,
  type ProvisioningProgressParams,
  ProvisioningProgressParamsSchema,
  type ProvisioningStatus,
  type ShellReportShareResult,
} from '@verdict/shared';
import { engineCall, onEngineEvent } from './client';

export type {
  BrowserDownloadPhase,
  BrowserInstallResult,
  BrowserStatus,
  ConsentDecision,
  ConsentHistoryEntry,
  ConsentHistoryKind,
  HostToolName,
  HostToolStatus,
  McpApprovalAction,
  ProvisioningProgressParams,
  ProvisioningStatus,
  ReportShareFile,
  ShellReportShareResult,
} from '@verdict/shared';

/** One page of the trust and consent history, newest first. */
export interface ConsentHistoryPage {
  entries: ConsentHistoryEntry[];
  /** Pass back as `cursor` for the next page; `null` on the last page. */
  nextCursor: string | null;
}

/**
 * What the app needs from the engine outside any run (SPEC §1.2, §4.9, §9.8): first-run
 * provisioning, the read-only trust and consent history, and report sharing. The desktop app asks
 * the engine through the shell; the headless preview and tests use `src/dev/demo-system.ts`.
 */
export interface SystemBackend {
  readonly kind: 'engine' | 'demo';
  /** Host tools and the test browser, detected afresh on every call. */
  provisioningStatus(): Promise<ProvisioningStatus>;
  /** Starts the browser download (or returns the one in progress); progress arrives by event. */
  installBrowser(): Promise<BrowserInstallResult>;
  /** Stops a download and removes its partial files; `false` when it is unknown or finished. */
  cancelBrowser(downloadId: string): Promise<boolean>;
  /** Subscribes to browser download progress; returns the unsubscribe function. */
  onProvisioningProgress(handler: (progress: ProvisioningProgressParams) => void): () => void;
  listConsentHistory(params: {
    kind?: ConsentHistoryKind | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
  }): Promise<ConsentHistoryPage>;
  /**
   * Writes the run's read-only redacted report into a new folder inside the folder the shell
   * chooses: the remembered one, or one the user picks in the native picker (always with
   * `chooseFolder`, or when none is remembered). The renderer never names the destination.
   */
  shareRun(runId: string, options: { chooseFolder: boolean }): Promise<ShellReportShareResult>;
  /** The folder the next share writes into, for display; `null` when none is remembered. */
  shareFolder(): Promise<string | null>;
}

/** The engine behind the desktop shell. */
export function createEngineSystemBackend(): SystemBackend {
  return {
    kind: 'engine',
    provisioningStatus() {
      return engineCall('engine.provisioning.status', {});
    },
    installBrowser() {
      return engineCall('engine.provisioning.browser.install', {});
    },
    async cancelBrowser(downloadId) {
      return (await engineCall('engine.provisioning.browser.cancel', { downloadId })).cancelled;
    },
    onProvisioningProgress(handler) {
      let stopped = false;
      let unlisten: (() => void) | undefined;
      onEngineEvent((notification) => {
        if (notification.method !== PROVISIONING_PROGRESS_METHOD) {
          return;
        }
        const parsed = ProvisioningProgressParamsSchema.safeParse(notification.params);
        if (parsed.success) {
          handler(parsed.data);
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
    async listConsentHistory({ kind, limit, cursor }) {
      return engineCall('engine.consentHistory.list', {
        limit: limit ?? 50,
        ...(kind === undefined ? {} : { kind }),
        ...(cursor === undefined ? {} : { cursor }),
      });
    },
    shareRun(runId, { chooseFolder }) {
      return engineCall('shell.runs.share', chooseFolder ? { runId, chooseFolder } : { runId });
    },
    async shareFolder() {
      return (await engineCall('shell.runs.shareFolder', {})).folder;
    },
  };
}

let installed: SystemBackend | undefined;

export function installSystemBackend(backend: SystemBackend): void {
  installed = backend;
}

export function systemBackend(): SystemBackend {
  if (installed === undefined) {
    throw new Error('No system backend installed');
  }
  return installed;
}
