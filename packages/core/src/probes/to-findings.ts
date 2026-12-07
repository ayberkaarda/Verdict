// Probe candidate -> finding draft (SPEC §6, §9.7): category `security`, source `probe`, the rule
// id, a structural target with every secret-holding path segment masked, group key
// `probe:<ruleId>:<target>`, and observations citing the candidate's redacted exchanges (at most
// three) by index. The run host (`ProbeRunHost.report`) persists the exchanges as `http_response`
// evidence owned by the finding, rewrites the citations to evidence ids and persists the finding.

import { randomUUID } from 'node:crypto';
import type { Finding } from '@verdict/shared';
import type { Redactor } from '../security/redactor.js';
import { maskStructuralPath } from '../security/structural-key.js';
import { PROBE_LIMITS, redactProbeText } from './limits.js';
import type { ProbeCandidate, ProbeExchange, ProbeObservation, ProbeRunResult } from './types.js';

/** A finding before its evidence exists (the shape of `ProbeFindingDraft`) and its exchanges. */
export interface ProbeFindingParts {
  readonly draft: {
    /** The finding without observations. */
    readonly finding: Omit<Finding, 'observations'>;
    /** Observations citing indexes into `exchanges`. */
    readonly observations: readonly ProbeObservation[];
    /** The structural target. */
    readonly location: string;
  };
  /** Redacted exchanges, 1 to `PROBE_LIMITS.maxExchangesPerFinding`. */
  readonly exchanges: readonly ProbeExchange[];
}

export interface ProbeFindingContext {
  readonly runId: string;
  readonly redactor: Redactor;
}

/**
 * The structural target: the candidate's `origin + pathname` (IDOR keeps its `{id}` segment) with
 * each path segment that holds a secret replaced by a keyed token. Query and fragment are dropped.
 */
export function probeTarget(candidate: ProbeCandidate, redactor: Redactor): string {
  const origin = URL.parse(candidate.origin)?.origin ?? candidate.origin;
  let path = candidate.target.startsWith(origin)
    ? candidate.target.slice(origin.length)
    : (URL.parse(candidate.target)?.pathname ?? '/');
  path = path.replace(/[?#].*$/s, '');
  if (!path.startsWith('/')) path = `/${path}`;
  return origin + maskStructuralPath(path, /(\/)/, redactor);
}

/** The finding draft and exchanges of one candidate. */
export function probeFinding(
  candidate: ProbeCandidate,
  context: ProbeFindingContext,
): ProbeFindingParts {
  const { redactor, runId } = context;
  const redact = (text: string): string => redactor.redact(text);
  const exchanges = candidate.exchanges.slice(0, PROBE_LIMITS.maxExchangesPerFinding);
  const observations: ProbeObservation[] = candidate.observations
    .map((observation) => ({
      text: redactProbeText(observation.text, redactor, PROBE_LIMITS.observationChars),
      exchanges: [
        ...new Set(
          observation.exchanges.filter(
            (index) => Number.isInteger(index) && index >= 0 && index < exchanges.length,
          ),
        ),
      ].slice(0, PROBE_LIMITS.maxObservationExchanges),
    }))
    .filter((observation) => observation.exchanges.length > 0);
  const target = probeTarget(candidate, redactor);
  const first = exchanges[0];
  const finding: Omit<Finding, 'observations'> = {
    id: randomUUID(),
    runId,
    resultId: null,
    pageId: null,
    source: 'probe',
    severity: candidate.severity,
    confidence: Math.min(1, Math.max(0, candidate.confidence)),
    category: 'security',
    title: redact(candidate.title),
    hypothesis: redact(candidate.hypothesis),
    recommendation: redact(candidate.recommendation),
    reproductionSteps:
      first === undefined
        ? [`Probe ${target}`]
        : [`Send ${first.method} ${first.url} and inspect the response`],
    patchDiff: null,
    patchStatus: 'none',
    files: [],
    critic: {},
    groupKey: `probe:${candidate.ruleId}:${target}`,
    ruleId: candidate.ruleId,
    target,
    verification: candidate.verification,
  };
  return { draft: { finding, observations, location: target }, exchanges };
}

/** Every candidate of a probe run as finding drafts, in probe order. */
export function probeFindings(
  result: ProbeRunResult,
  context: ProbeFindingContext,
): readonly ProbeFindingParts[] {
  return result.probes.flatMap((probe) =>
    probe.candidates.map((candidate) => probeFinding(candidate, context)),
  );
}

/**
 * The evidence text of one exchange (already redacted and capped by `createProbeExchange`), for
 * hosts that store exchanges as `http_response` evidence.
 */
export function probeExchangeJson(exchange: ProbeExchange): string {
  return JSON.stringify({
    kind: exchange.kind,
    probe: exchange.probe,
    method: exchange.method,
    url: exchange.url,
    status: exchange.status,
    headers: exchange.headers,
    bodyExcerpt: exchange.bodyExcerpt,
    bodyTruncated: exchange.bodyTruncated,
    durationMs: Math.round(exchange.durationMs),
  });
}
