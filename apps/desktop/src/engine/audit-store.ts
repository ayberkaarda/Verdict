import { create } from 'zustand';
import type { AuditStatus } from './audit-types';
import type { RunBackend } from './run-backend';

/** The open dependency-audit consent question. */
export interface AuditPrompt {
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
  /** Records consent for the origin the dialog shows. */
  allow: (backend: RunBackend) => Promise<void>;
  close: () => void;
  /** A consent changed elsewhere (revoked in Settings). */
  changed: () => void;
  /** Marks a run's question as asked; `false` when it already was. */
  markAsked: (runId: string) => boolean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.';
}

/**
 * The app-wide dependency-audit consent (DESIGN.md "Dependency audit consent dialog"): the
 * Dashboard opt-in, Settings › Projects and the run view's audit block all open the same dialog.
 */
export const useAuditConsent = create<AuditConsentState>()((set, get) => ({
  prompt: null,
  open: false,
  version: 0,
  askedRuns: [],
  async ask(backend, path, projectName) {
    set({ prompt: { path, projectName, status: null, error: null, busy: false }, open: true });
    try {
      const status = await backend.auditStatus(path);
      if (get().prompt?.path === path) {
        set({ prompt: { path, projectName, status, error: null, busy: false } });
      }
    } catch (error) {
      if (get().prompt?.path === path) {
        set({ prompt: { path, projectName, status: null, error: message(error), busy: false } });
      }
    }
  },
  async allow(backend) {
    const prompt = get().prompt;
    const shown = prompt?.status ?? null;
    if (prompt === null || shown === null || prompt.busy) {
      return;
    }
    set({ prompt: { ...prompt, busy: true, error: null } });
    try {
      const fresh = await backend.grantAudit(shown);
      if (!fresh.consented) {
        // The folder or its registry changed while the dialog was open: show it as it is now.
        set({
          prompt: {
            ...prompt,
            status: fresh,
            busy: false,
            error: 'The registry changed since this dialog opened. Review it again.',
          },
          version: get().version + 1,
        });
        return;
      }
      set({
        prompt: { ...prompt, status: fresh, busy: false },
        open: false,
        version: get().version + 1,
      });
    } catch (error) {
      set({ prompt: { ...prompt, busy: false, error: message(error) } });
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
}));
