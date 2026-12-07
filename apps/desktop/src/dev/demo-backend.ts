/**
 * Development-only backend for the headless preview: answers the run API from the fixture in
 * `demo-run.ts` and plays its event stream on timers. Not used inside the desktop shell.
 */
import type { RunBackend } from '../engine/run-backend';
import type { RunEventEnvelope, RunMode, RunTarget } from '../engine/run-events';
import type { RunStoreState } from '../engine/run-store';
import type { StoreApi } from 'zustand/vanilla';
import { createDemoAudit } from './demo-audit';
import {
  DEMO_PROJECT_PATH,
  DEMO_TARGET,
  bindDemoEvent,
  demoRunEvents,
  demoTrustStatus,
  type TimedEvent,
} from './demo-run';
import type { DemoAuditKind, DemoScanner } from './demo-security';

/** Like the engine: an attach URL is shown without credentials, query or fragment. */
function displayTarget(target: RunTarget): RunTarget {
  if (target.kind === 'managed' || !URL.canParse(target.url)) {
    return target;
  }
  const url = new URL(target.url);
  return { ...target, url: `${url.protocol}//${url.host}${url.pathname}` };
}

export interface DemoBackendOptions {
  /** Playback speed; 1 is real time. */
  speed?: number;
  /** Id of the first run started through the backend. */
  firstRunId?: number;
  /** Whether a planner model is configured when a run starts (Plan and Generate then run). */
  planner?: () => boolean;
  /** The audit outcome of Standard and Deep runs started through the backend. */
  audit?: DemoAuditKind;
  /** Start with no stored audit consent. */
  noAuditConsents?: boolean;
  /** northwind-shop's registry changed since its audit consent. */
  registryChanged?: boolean;
}

/** What SCANNING reports for a demo run: none in Quick, no folder to audit when attached. */
export function demoScannerFor(
  mode: RunMode,
  target: RunTarget,
  audit: DemoAuditKind = 'no_consent',
  incomplete = false,
): DemoScanner | undefined {
  if (mode === 'quick') {
    return undefined;
  }
  return { audit: target.kind === 'attach' ? 'attach' : audit, incomplete };
}

export function createDemoBackend(options: DemoBackendOptions = {}): RunBackend {
  const speed = options.speed ?? 1;
  const trusted = new Set<string>([
    DEMO_PROJECT_PATH,
    'D:\\work\\pocket-ledger',
    'D:\\sites\\fieldnotes-blog',
    'D:\\work\\relay-chat',
  ]);
  const handlers = new Set<(envelope: RunEventEnvelope) => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>[]>();
  const started = new Map<string, number>();
  const targets = new Map<string, RunTarget>();
  const modes = new Map<string, RunMode>();
  let nextRun = options.firstRunId ?? 42;
  const audit = createDemoAudit({
    isTrusted: (path) => trusted.has(path),
    empty: options.noAuditConsents === true,
    demoRegistryChanged: options.registryChanged === true,
  });

  // Like the engine: the audit runs only with a consent for the registry resolved now.
  const auditKindOf = (target: RunTarget): DemoAuditKind => {
    if (target.kind === 'attach') {
      return 'attach';
    }
    const status = audit.status(target.projectPath);
    if (status.consented) {
      return 'ran';
    }
    return status.consent === null ? (options.audit ?? 'no_consent') : 'registry_changed';
  };

  const emit = (envelope: RunEventEnvelope) => {
    for (const handler of handlers) {
      handler(envelope);
    }
  };

  return {
    kind: 'demo',
    pickFolder() {
      return Promise.resolve(DEMO_PROJECT_PATH);
    },
    trustStatus(path) {
      return Promise.resolve(demoTrustStatus(path, trusted));
    },
    trust(shown) {
      trusted.add(shown.canonicalPath);
      return Promise.resolve(demoTrustStatus(shown.canonicalPath, trusted));
    },
    startRun(params) {
      if (params.target.kind === 'managed' && !trusted.has(params.target.projectPath)) {
        return Promise.resolve({
          ok: false,
          code: 'workspace_untrusted',
          message: 'Managed launch needs a trusted folder.',
        });
      }
      const runId = String(nextRun);
      nextRun += 1;
      const startedAt = Date.now();
      const pending = demoRunEvents({
        startedAt,
        target: displayTarget(params.target),
        planner: options.planner?.() ?? false,
        mode: params.mode,
        adaptive: params.mode !== 'quick',
        openapi: params.target.kind === 'attach',
        visual: true,
        scanner: demoScannerFor(params.mode, params.target, auditKindOf(params.target)),
      }).map(({ atMs, event }) =>
        setTimeout(() => {
          emit({ runId, event: bindDemoEvent(event, runId) });
        }, atMs / speed),
      );
      timers.set(runId, pending);
      started.set(runId, startedAt);
      targets.set(runId, displayTarget(params.target));
      modes.set(runId, params.mode);
      return Promise.resolve({ ok: true, runId });
    },
    cancelRun(runId) {
      for (const timer of timers.get(runId) ?? []) {
        clearTimeout(timer);
      }
      timers.delete(runId);
      const startedAt = started.get(runId) ?? Date.now();
      setTimeout(() => {
        emit({
          runId,
          event: {
            type: 'run_finished',
            partial: true,
            summary: {
              runId,
              status: 'cancelled',
              partial: true,
              partialReason: 'cancelled',
              mode: modes.get(runId) ?? 'quick',
              target: targets.get(runId) ?? DEMO_TARGET,
              startedAt,
              finishedAt: Date.now(),
              pages: [],
              tests: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, timeout: 0 },
              score: null,
              diagnosis: [],
              error: null,
            },
          },
        });
      }, 300);
      return Promise.resolve();
    },
    answerLlmFallback() {
      // The demo run never waits for the question.
      return Promise.resolve(false);
    },
    answerOpenApiApproval(runId, origin, operations) {
      // Like the engine: the answer is logged and stored; a skip is asked again next run.
      setTimeout(() => {
        emit({
          runId,
          event: {
            type: 'log',
            level: 'info',
            message:
              operations === null
                ? `no OpenAPI operation of ${origin} was approved; none is called in this run, and the next run asks again`
                : `${String(operations.length)} OpenAPI operation(s) of ${origin} approved and stored`,
          },
        });
      }, 250);
      return Promise.resolve(true);
    },
    auditStatus(path) {
      return Promise.resolve(audit.status(path));
    },
    grantAudit(path, shown) {
      return Promise.resolve(audit.grant(path, shown));
    },
    revokeAudit(path) {
      return Promise.resolve(audit.revoke(path));
    },
    listAuditConsents() {
      return Promise.resolve(audit.list());
    },
    onRunEvent(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
  };
}

/**
 * Puts the demo run on screen as if it had started `offsetMs` ago: earlier events are applied at
 * their recorded times, later ones play in real time. Used for deterministic screenshots.
 */
export function playDemoRunFrom(
  store: StoreApi<RunStoreState>,
  offsetMs: number,
  variant: {
    planner?: boolean;
    events?: readonly TimedEvent[];
    mode?: RunMode;
    /** An attach run whose reused api asks for an OpenAPI approval. */
    openapi?: boolean;
    /** The dependency audit outcome of a Standard or Deep run. */
    audit?: DemoAuditKind;
    /** The scan runs out of its share of the budget. */
    incompleteScan?: boolean;
  } = {},
): () => void {
  const startedAt = Date.now() - offsetMs;
  const runId = '42';
  const mode = variant.mode ?? 'quick';
  const target: RunTarget =
    variant.openapi === true
      ? { kind: 'attach', url: 'http://localhost:5173', projectPath: DEMO_PROJECT_PATH }
      : { kind: 'managed', projectPath: DEMO_PROJECT_PATH };
  store.getState().begin({ runId, mode, target, startedAt });
  const timers: ReturnType<typeof setTimeout>[] = [];
  const events =
    variant.events ??
    demoRunEvents({
      startedAt,
      planner: variant.planner ?? false,
      mode,
      target,
      adaptive: mode !== 'quick',
      openapi: variant.openapi === true,
      visual: true,
      scanner: demoScannerFor(mode, target, variant.audit, variant.incompleteScan === true),
    });
  for (const { atMs, event } of events) {
    const bound = bindDemoEvent(event, runId);
    if (atMs <= offsetMs) {
      store.getState().receive({ runId, event: bound }, startedAt + atMs);
    } else {
      timers.push(
        setTimeout(() => {
          store.getState().receive({ runId, event: bound }, Date.now());
        }, atMs - offsetMs),
      );
    }
  }
  return () => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
  };
}
