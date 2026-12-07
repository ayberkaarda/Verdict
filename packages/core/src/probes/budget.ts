// The probe request budget (SPEC §9.7): one shared cap over all probes and origins
// (`PROBE_LIMITS.maxRequests`), a cap per probe (`PROBE_CAPS`) and the PROBING time budget. Every
// HTTP request, navigation and form submit is charged before it is sent.

import type { ProbeId } from '@verdict/shared';
import { PROBE_CAPS, PROBE_LIMITS } from './limits.js';
import { ProbeRefusedError, type ProbeBudget, type ProbeDebitKind } from './types.js';

export interface ProbeBudgetOptions {
  /** Milliseconds PROBING may take (`min(probeMs, remaining)`). */
  readonly timeMs: number;
  /** The run's deadline or cancel signal; aborting it aborts the budget's signal. */
  readonly signal?: AbortSignal;
  /** Shared cap; defaults to `PROBE_LIMITS.maxRequests` and is never raised above it. */
  readonly maxRequests?: number;
  /** Per-probe caps; default `PROBE_CAPS`, never raised above them. */
  readonly caps?: Partial<Readonly<Record<ProbeId, number>>>;
  /** Clock; injectable for tests. */
  readonly now?: () => number;
}

export interface ControlledProbeBudget extends ProbeBudget {
  /** Requests charged per kind (for diagnostics). */
  readonly byKind: Readonly<Record<ProbeDebitKind, number>>;
  /** Releases the deadline timer. */
  dispose(): void;
}

/** Creates the run's probe budget. */
export function createProbeBudget(options: ProbeBudgetOptions): ControlledProbeBudget {
  const now = options.now ?? Date.now;
  const timeMs = Math.max(0, options.timeMs);
  const deadline = now() + timeMs;
  const maxRequests = Math.min(
    PROBE_LIMITS.maxRequests,
    Math.max(0, options.maxRequests ?? PROBE_LIMITS.maxRequests),
  );
  const capOf = (probe: ProbeId): number =>
    Math.min(PROBE_CAPS[probe], Math.max(0, options.caps?.[probe] ?? PROBE_CAPS[probe]));

  const timer = new AbortController();
  const handle = setTimeout(() => {
    timer.abort(new DOMException('The probe time budget is spent', 'TimeoutError'));
  }, timeMs);
  handle.unref();
  const signal =
    options.signal === undefined ? timer.signal : AbortSignal.any([options.signal, timer.signal]);

  const used = new Map<ProbeId, number>();
  const byKind: Record<ProbeDebitKind, number> = { http: 0, navigation: 0, submit: 0 };
  let total = 0;

  const remaining = (probe: ProbeId): number =>
    Math.max(0, Math.min(capOf(probe) - (used.get(probe) ?? 0), maxRequests - total));

  return {
    get used(): number {
      return total;
    },
    byKind,
    usedBy: (probe) => used.get(probe) ?? 0,
    remaining,
    debit(probe, kind): void {
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException('The probe run was aborted', 'AbortError');
      }
      if (remaining(probe) <= 0) {
        throw new ProbeRefusedError('budget', `The request budget of ${probe} is spent`);
      }
      used.set(probe, (used.get(probe) ?? 0) + 1);
      byKind[kind] += 1;
      total += 1;
    },
    remainingMs: () => Math.max(0, deadline - now()),
    signal,
    dispose(): void {
      clearTimeout(handle);
    },
  };
}
