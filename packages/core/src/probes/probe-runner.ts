// The probe runner (SPEC §9.7): runs the checks one after another in `PROBE_ORDER`, each with
// handles bound to its own probe id, within the shared request budget and the PROBING time budget.
// A budget, deadline or cancel stop keeps what was found: the stopped probe is `incomplete`, the
// probes after it are `not_run` with the same reason, and the run is `incomplete`. A probe that
// spent only its own cap does not stop the others.

import type { ProbeId } from '@verdict/shared';
import { PROBE_CHECKS, type ProbeCheckMap } from './checks/index.js';
import { abortReason, stopReasonOf } from './checks/shared.js';
import { createProbeExchange, PROBE_ORDER, redactProbeText } from './limits.js';
import { createNonce } from './markers.js';
import type {
  ProbeCheckBudget,
  ProbeCheckContext,
  ProbeCheckOutcome,
  ProbeOutcome,
  ProbeRunInput,
  ProbeRunResult,
  ProbeStopReason,
} from './types.js';

export interface RunProbesOptions {
  /** Replaces checks (tests). */
  readonly checks?: Partial<ProbeCheckMap>;
}

/** Most severe stop first: a cancel outranks the deadline, the deadline the budget. */
const STOP_RANK: Readonly<Record<ProbeStopReason, number>> = {
  cancelled: 3,
  deadline: 2,
  budget: 1,
};

function worse(a: ProbeStopReason | null, b: ProbeStopReason): ProbeStopReason {
  return a === null || STOP_RANK[b] > STOP_RANK[a] ? b : a;
}

function checkBudget(input: ProbeRunInput, probe: ProbeId): ProbeCheckBudget {
  const { budget } = input;
  return {
    used: () => budget.usedBy(probe),
    remaining: () => budget.remaining(probe),
    remainingMs: () => budget.remainingMs(),
    signal: budget.signal,
  };
}

async function runOne<P extends ProbeId>(
  input: ProbeRunInput,
  probe: P,
  checks: Pick<ProbeCheckMap, P>,
): Promise<ProbeCheckOutcome> {
  const handles = input.clients.forProbe(probe);
  const context: ProbeCheckContext<P> = {
    probe,
    surface: input.surface,
    scope: input.scope,
    http: handles.http,
    browser: handles.browser,
    budget: checkBudget(input, probe),
    nonce: createNonce,
    redact: (text, maxChars) => redactProbeText(text, input.redactor, maxChars),
    exchange: (record) => createProbeExchange(record, input.redactor),
    log: (level, text) => {
      input.log(level, text);
    },
  };
  const check = checks[probe];
  try {
    return await check.run(context);
  } catch (error) {
    const reason = stopReasonOf(error, input.budget.signal);
    if (reason !== null) return { status: 'incomplete', reason, candidates: [] };
    // A defect in one check must not end PROBING, but its targets were not covered: incomplete
    // without a stop reason (the security score shows partial).
    const name = error instanceof Error ? error.name : 'Error';
    input.log('error', redactProbeText(`probe ${probe} failed (${name})`, input.redactor));
    return { status: 'incomplete', candidates: [] };
  }
}

/** Runs the probes against the scope's origins; never rejects. */
export async function runProbes(
  input: ProbeRunInput,
  options: RunProbesOptions = {},
): Promise<ProbeRunResult> {
  const checks: ProbeCheckMap = { ...PROBE_CHECKS, ...options.checks };
  const wanted = new Set<ProbeId>(input.probes ?? PROBE_ORDER);
  const { budget } = input;
  const startUsed = budget.used;
  const probes: ProbeOutcome[] = [];
  /** Ends the run: every later probe is not run. */
  let halt: ProbeStopReason | null = null;
  /** The run's status reason (a probe can be incomplete without halting the others). */
  let incomplete: ProbeStopReason | null = null;

  for (const id of PROBE_ORDER) {
    if (!wanted.has(id)) continue;
    if (halt === null && budget.signal.aborted) halt = abortReason(budget.signal);
    if (halt === null && budget.remaining(id) <= 0) {
      // Nothing left for this probe: the shared cap is spent.
      halt = 'budget';
    }
    if (halt !== null) {
      incomplete = worse(incomplete, halt);
      probes.push({ id, status: 'not_run', reason: halt, candidates: [], requests: 0 });
      continue;
    }

    const before = budget.usedBy(id);
    const outcome = await runOne(input, id, checks);
    const requests = budget.usedBy(id) - before;
    probes.push({ ...outcome, id, requests });
    input.log(
      'info',
      redactProbeText(
        `probe ${id} ${outcome.status}${outcome.status === 'completed' ? '' : ` (${outcome.reason ?? 'not covered'})`}: ${String(requests)} request(s), ${String(outcome.candidates.length)} finding(s)`,
        input.redactor,
      ),
    );
    // An incomplete probe without a stop reason (not covered) stops nothing; the orchestrator's
    // summary marks PROBING incomplete from the probe itself.
    if (outcome.status !== 'incomplete' || outcome.reason === undefined) continue;
    incomplete = worse(incomplete, outcome.reason);
    if (outcome.reason !== 'budget') halt = outcome.reason;
  }

  const requests = budget.used - startUsed;
  return incomplete === null
    ? { status: 'completed', probes, requests }
    : { status: 'incomplete', reason: incomplete, probes, requests };
}
