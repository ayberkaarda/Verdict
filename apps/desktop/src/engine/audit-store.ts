import { create } from 'zustand';
import type { AuditStatus } from './audit-types';
import type { RunBackend } from './run-backend';

/** The open dependency-audit consent question. */
export interface AuditPrompt {
  /** Identifies this question: replies for an older one are never applied to it. */
  requestId: number;
  /** The folder the question was opened for; the grant sends it as `path`. */
  path: string;
  projectName: string;
  /** `null` while the status loads. */
  status: AuditStatus | null;
  error: string | null;
  busy: boolean;
}

interface AuditConsentState {
  prompt: AuditPrompt | null;
  /** Whether the dialog is shown (the prompt stays while it leaves). */
  open: boolean;
  /** Bumps whenever a consent was granted or revoked, so lists and opt-ins reload. */
  version: number;
  /** Runs whose "registry changed" question was already asked. */
  askedRuns: readonly string[];
  /** Opens the dialog for a project folder and loads what it would send where. */
  ask: (backend: RunBackend, path: string, projectName: string) => Promise<void>;
  /**
   * Records consent for the origin the rendered dialog shows. `requestId` is the prompt the
   * Allow button belongs to: nothing happens unless that prompt is still the open one.
   */
  allow: (backend: RunBackend, requestId: number) => Promise<void>;
  close: () => void;
  /** A consent changed elsewhere (revoked in Settings). */
  changed: () => void;
  /** Marks a run's question as asked; `false` when it already was. */
  markAsked: (runId: string) => boolean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.';
}

let nextRequest = 1;

/**
 * The app-wide dependency-audit consent (DESIGN.md "Dependency audit consent dialog"): the
 * Dashboard opt-in, Settings › Projects and the run view's audit block all open the same dialog.
 * Every reply (status or grant) is applied only to the question it was asked for, and only while
 * that question is open, so a late reply never changes or closes a newer dialog.
 */
export const useAuditConsent = create<AuditConsentState>()((set, get) => {
  /** Applies `patch` to the prompt when `requestId` is still the open question. */
  const update = (requestId: number, patch: Partial<AuditPrompt>, extra?: { open?: boolean }) => {
    const { prompt, open } = get();
    if (prompt?.requestId !== requestId || !open) {
      return;
    }
    set({ prompt: { ...prompt, ...patch }, ...extra });
  };
  return {
    prompt: null,
    open: false,
    version: 0,
    askedRuns: [],
    async ask(backend, path, projectName) {
      const requestId = nextRequest;
      nextRequest += 1;
      set({
        prompt: { requestId, path, projectName, status: null, error: null, busy: false },
        open: true,
      });
      try {
        const status = await backend.auditStatus(path);
        update(requestId, { status, error: null });
      } catch (error) {
        update(requestId, { status: null, error: message(error) });
      }
    },
    async allow(backend, requestId) {
      const { prompt, open } = get();
      const shown = prompt?.status ?? null;
      if (!open || prompt?.requestId !== requestId || shown === null) {
        return;
      }
      if (prompt.busy) {
        return;
      }
      update(requestId, { busy: true, error: null });
      try {
        const fresh = await backend.grantAudit(prompt.path, shown);
        // A consent may have been recorded even when its dialog has gone: lists reload either way.
        set({ version: get().version + 1 });
        if (!fresh.consented) {
          // The folder or its registry changed while the dialog was open: show it as it is now.
          update(requestId, {
            status: fresh,
            busy: false,
            error: 'The registry changed since this dialog opened. Review it again.',
          });
          return;
        }
        update(requestId, { status: fresh, busy: false }, { open: false });
      } catch (error) {
        update(requestId, { busy: false, error: message(error) });
      }
    },
    close() {
      set({ open: false });
    },
    changed() {
      set({ version: get().version + 1 });
    },
    markAsked(runId) {
      if (get().askedRuns.includes(runId)) {
        return false;
      }
      set({ askedRuns: [...get().askedRuns, runId] });
      return true;
    },
  };
});
