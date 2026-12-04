import { engineCall } from './client';
import type {
  EvidenceReadResult,
  FailureBundle,
  FindingInfo,
  HealDecisionResult,
  PendingHealInfo,
  RunDetail,
  RunDiffResult,
  RunExport,
  RunListPage,
} from './history-types';

/**
 * Everything the History, RunView and TestDetail screens read about stored runs (SPEC §6, §8.6,
 * §9.2). The desktop app asks the engine through the shell; the headless preview and tests use
 * the demo backend (`src/dev/demo-history.ts`). Refusals (`not_found`, `stale_heal`, …) come back
 * as typed results; a thrown error means the call itself failed.
 */
export interface HistoryBackend {
  readonly kind: 'engine' | 'demo';
  /** Stored runs, newest first. */
  listRuns(params?: { projectId?: string; limit?: number; cursor?: string }): Promise<RunListPage>;
  /** One run with its results; `null` for an unknown run. */
  getRun(runId: string): Promise<RunDetail | null>;
  diffRuns(before: string, after: string): Promise<RunDiffResult>;
  /** The run as a redacted JSON document; `null` for an unknown run. */
  exportRun(runId: string): Promise<RunExport | null>;
  /** Findings of a run, most severe first. */
  listFindings(runId: string): Promise<FindingInfo[]>;
  /** The failure bundle of one result; `null` for an unknown result. */
  getBundle(resultId: string): Promise<FailureBundle | null>;
  readEvidence(runId: string, evidenceId: string): Promise<EvidenceReadResult>;
  /** Heals of a project waiting for approval. */
  listHeals(projectId: string): Promise<PendingHealInfo[]>;
  approveHeal(healId: string): Promise<HealDecisionResult>;
  rejectHeal(healId: string): Promise<HealDecisionResult>;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Evidence goes into a data URL only as PNG or JPEG with clean base64; anything else is refused
 * as `unsupported` instead of reaching an `<img>`.
 */
export function safeEvidence(result: EvidenceReadResult): EvidenceReadResult {
  if (!result.ok || result.content.type !== 'image') {
    return result;
  }
  if (BASE64.test(result.content.base64)) {
    return result;
  }
  return { ok: false, code: 'unsupported', message: 'This evidence cannot be shown.' };
}

/** The engine behind the desktop shell; every method is typed by the shared contract. */
export function createEngineHistoryBackend(): HistoryBackend {
  return {
    kind: 'engine',
    async listRuns(params = {}) {
      return engineCall('engine.runs.list', { limit: 50, ...params });
    },
    async getRun(runId) {
      return engineCall('engine.runs.get', { runId });
    },
    async diffRuns(before, after) {
      return engineCall('engine.runs.diff', { before, after });
    },
    async exportRun(runId) {
      return engineCall('engine.runs.export', { runId });
    },
    async listFindings(runId) {
      return (await engineCall('engine.findings.list', { runId })).findings;
    },
    async getBundle(resultId) {
      return engineCall('engine.bundle.get', { resultId });
    },
    async readEvidence(runId, evidenceId) {
      return safeEvidence(await engineCall('engine.evidence.read', { runId, evidenceId }));
    },
    async listHeals(projectId) {
      return (await engineCall('engine.heals.list', { projectId })).heals;
    },
    async approveHeal(healId) {
      return engineCall('engine.heals.approve', { healId });
    },
    async rejectHeal(healId) {
      return engineCall('engine.heals.reject', { healId });
    },
  };
}
