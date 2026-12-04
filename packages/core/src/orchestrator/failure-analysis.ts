// ANALYZING (SPEC §4.7, §8.1): the failed results of a run go through the deterministic pipeline
// first. They are grouped; each group is diagnosed by the known-failure catalog (no LLM) and its
// stacks are mapped to workspace locations (browser stacks through source maps, 5xx responses
// through the stderr stacks the owning service logged around the failing step). Only groups the
// catalog cannot explain reach the analyzer model, one call each while the run's counter allows;
// the rest are reported from their evidence alone. Every model draft passes the FindingCritic
// before it is stored. Findings are reported one by one, so a run stopped midway keeps them.

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { EvidenceKind, Finding, Observation, TestSpec } from '@verdict/shared';
import type { LlmFailure } from '../ai/planner.js';
import { FindingCritic, type CriticResult } from '../analysis/critic.js';
import { fallbackFinding, type AnalyzeOutcome } from '../analysis/failure-analyzer.js';
import type {
  EvidenceItem,
  FailedResult,
  FailureGroup,
  SourceLocation,
} from '../analysis/failure-types.js';
import type { FindingDraft } from '../analysis/finding-schema.js';
import { groupFailures } from '../analysis/grouper.js';
import { KnownFailureCatalog, type CatalogMatch } from '../analysis/known-failures/index.js';
import type { SourceExcerpt } from '../analysis/stack/excerpt.js';
import {
  StackMapper,
  type MappedLocation,
  type ServiceOutput,
  type StackMapResult,
} from '../analysis/stack-mapper.js';
import type { ActionHistoryEntry, RetriedSpecResult } from '../browser/index.js';
import type { OriginSet } from '../network/origin-set.js';
import { SafeHttpClient } from '../network/safe-http-client.js';
import type { PathPolicy } from '../policy/path-policy.js';
import type { Redactor } from '../security/redactor.js';
import type { AnalyzeInput } from './llm-run.js';
import type { EvidenceRecord } from './run-store.js';

/** A failed (or timed-out) result waiting for analysis. */
export interface AnalysisCandidate {
  /** The `test_results` id. */
  readonly resultId: string;
  readonly spec: TestSpec;
  /** The final attempt's outcome (both attempts' evidence when it was retried). */
  readonly result: RetriedSpecResult;
  /** The evidence rows stored for the result, in the order of `result.evidence`. */
  readonly evidence: readonly StoredEvidence[];
  /** The URL of the page under test, for the finding's `target`. */
  readonly target: string | null;
  readonly urlPath: string;
}

export interface StoredEvidence {
  readonly id: string;
  readonly kind: EvidenceKind;
  readonly path: string;
}

/** What ANALYZING needs from the run. */
export interface FailureAnalysisHost {
  readonly runId: string;
  redactor(): Redactor;
  log(level: 'info' | 'warn' | 'error', text: string): void;
  /** Stores evidence rows owned by a result; returns their ids in order. */
  insertEvidence(resultId: string, items: readonly EvidenceRecord[]): string[];
  /** Emits and persists one finding; `location` is `file:line:column` or `unknown`. */
  report(finding: Finding, location: string): void;
  /** The analyzer role; null when no model can be used for this group. */
  analyze(input: AnalyzeInput): Promise<AnalyzeOutcome | null>;
  /** Whether a model call can be made now: a ready LLM and a call left on the counter. */
  analysisAvailability(): Promise<AnalysisAvailability>;
  readonly services: () => readonly ServiceOutput[];
  /** Without a workspace no location is mapped and no file or patch is verified. */
  readonly paths: PathPolicy | undefined;
  readonly origins: OriginSet;
  /** Loopback-only map fetches for loopback runs. */
  readonly loopbackOnly: boolean;
  readonly frameworks: readonly string[];
}

export type AnalysisAvailability = 'ready' | 'no_model' | 'no_calls';

export interface AnalysisOutcome {
  readonly groups: number;
  readonly catalog: number;
  readonly llm: number;
  /** Groups reported from their evidence alone (no model, no call left, or a failed call). */
  readonly evidenceOnly: number;
  /** Groups left when the phase was stopped. */
  readonly notAnalyzed: number;
}

/** Catalog findings carry this confidence (SPEC §8.2). */
export const CATALOG_CONFIDENCE = 0.9;
/** Confidence cap when the server stack was one of several in the window (SPEC §8.3). */
export const AMBIGUOUS_STACK_CAP = 0.6;
/** Half-width of the window in which service stderr lines join a result's evidence. */
const STDERR_WINDOW_MS = 2_000;
const STDERR_ITEMS = 20;
const ARIA_CHARS = 8_000;
const OBSERVATIONS_MAX = 8;
const IDS_PER_OBSERVATION = 5;
const TITLE_MAX = 100;
const NO_CALL_LEFT: LlmFailure = {
  kind: 'budget',
  message: 'no LLM call left for failure analysis',
};
const NO_MODEL: LlmFailure = { kind: 'refused', message: 'no analyzer model is available' };

/** Read through a function: the signal may have been aborted while a call was awaited. */
function aborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function iso(ms: number | undefined): string | null {
  return ms === undefined || !Number.isFinite(ms) ? null : new Date(ms).toISOString();
}

/** The `[start, end]` epoch range of the failing step (or of the whole test). */
function stepWindow(
  history: readonly ActionHistoryEntry[],
  failedStepIndex: number | null,
): { start: number | undefined; end: number | undefined } {
  const own =
    failedStepIndex === null
      ? history
      : history.filter((entry) => entry.stepIndex === failedStepIndex);
  const pool = own.length > 0 ? own : history;
  const times = pool.map((entry) => entry.t);
  return times.length === 0
    ? { start: undefined, end: undefined }
    : { start: Math.min(...times), end: Math.max(...times) };
}

/** One `step` item per spec step up to the last one that ran, in order. */
function stepItems(spec: TestSpec, history: readonly ActionHistoryEntry[]): EvidenceItem[] {
  const last = history.reduce((max, entry) => Math.max(max, entry.stepIndex), -1);
  const items: EvidenceItem[] = [];
  for (let index = 0; index <= last; index += 1) {
    const entries = history.filter((entry) => entry.stepIndex === index);
    const after = entries.find((entry) => entry.phase === 'after');
    const target = (after ?? entries[0])?.target ?? null;
    const action = spec.steps[index]?.action ?? entries[0]?.action ?? 'unknown';
    const outcome =
      after === undefined ? 'did not finish' : after.ok === true ? 'passed' : 'failed';
    items.push({
      id: `step#${String(index + 1)}`,
      kind: 'step',
      text: `${action}${target === null ? '' : ` ${target}`}: ${outcome}`,
    });
  }
  return items;
}

/** Service stderr lines written around the failing step. */
function stderrItems(
  services: readonly ServiceOutput[],
  start: number | undefined,
  end: number | undefined,
  redactor: Redactor,
): EvidenceItem[] {
  if (start === undefined || end === undefined) return [];
  const from = start - STDERR_WINDOW_MS;
  const to = end + STDERR_WINDOW_MS;
  const lines = services.flatMap((service) =>
    service.lines
      .filter(
        (line) =>
          (line.stream === undefined || line.stream === 'stderr') &&
          line.at >= from &&
          line.at <= to &&
          line.line.trim() !== '',
      )
      .map((line) => ({ service: service.name, line })),
  );
  return lines
    .sort((a, b) => a.line.at - b.line.at)
    .slice(-STDERR_ITEMS)
    .map(({ service, line }, index) => ({
      id: `stderr#${String(index + 1)}`,
      kind: 'stderr' as const,
      text: redactor.redact(line.line),
      service,
    }));
}

async function ariaText(path: string, redactor: Redactor): Promise<string | null> {
  try {
    return clip(redactor.redact(await readFile(path, 'utf8')), ARIA_CHARS);
  } catch {
    return null;
  }
}

/** A result's failure bundle with stable evidence ids, and where each id is stored. */
interface Bundle {
  readonly failed: FailedResult;
  /** Bundle evidence id → `evidence` row id; stderr and stack rows are added when reported. */
  readonly rows: Map<string, string>;
  readonly candidate: AnalysisCandidate;
}

async function buildBundle(
  candidate: AnalysisCandidate,
  services: readonly ServiceOutput[],
  redactor: Redactor,
): Promise<Bundle> {
  const { result, spec } = candidate;
  const rows = new Map<string, string>();
  // The in-memory observations are the final attempt's: cite that attempt's stored file.
  const lastRow = (kind: EvidenceKind): string | undefined =>
    [...candidate.evidence].reverse().find((row) => row.kind === kind)?.id;
  const evidence: EvidenceItem[] = [];
  const add = (item: EvidenceItem, kind: EvidenceKind | null): void => {
    evidence.push(item);
    const row = kind === null ? undefined : lastRow(kind);
    if (row !== undefined) rows.set(item.id, row);
  };

  for (const item of stepItems(spec, result.actionHistory)) add(item, null);
  result.pageErrors.forEach((error, index) => {
    add(
      {
        id: `page_error#${String(index + 1)}`,
        kind: 'page_error',
        text: redactor.redact(error.stack ?? error.message),
      },
      'page_error',
    );
  });
  result.consoleErrors.forEach((entry, index) => {
    add(
      { id: `console#${String(index + 1)}`, kind: 'console', text: redactor.redact(entry.text) },
      'console',
    );
  });
  let net = 0;
  for (const response of result.httpErrors) {
    net += 1;
    // `METHOD <url> -> STATUS` lets stack correlation match the logged request line's method.
    const head = `${response.method} ${response.url} -> ${String(response.status)}`;
    const body = response.bodyPreview === null ? '' : `\n${response.bodyPreview}`;
    add(
      {
        id: `net#${String(net)}`,
        kind: 'http_response',
        text: redactor.redact(`${head}${body}`),
        url: redactor.redact(response.url),
        status: response.status,
      },
      'http_response',
    );
  }
  for (const failure of result.transportFailures) {
    net += 1;
    add(
      {
        id: `net#${String(net)}`,
        kind: 'transport_failure',
        text: redactor.redact(`${failure.method} ${failure.url} failed: ${failure.failure}`),
        url: redactor.redact(failure.url),
      },
      'transport_failure',
    );
  }
  const window = stepWindow(result.actionHistory, result.failedStepIndex);
  // Server output joins the bundle only when the server took part in the failure (a 5xx or a
  // failed request): tests run in parallel, so unrelated lines are in the window too.
  const serverInvolved =
    result.httpErrors.some((response) => response.status >= 500) ||
    result.transportFailures.length > 0;
  if (serverInvolved) {
    for (const item of stderrItems(services, window.start, window.end, redactor)) add(item, null);
  }
  const aria = [...result.evidence].reverse().find((item) => item.kind === 'aria_snapshot');
  if (aria !== undefined) {
    const text = await ariaText(aria.path, redactor);
    if (text !== null) add({ id: 'aria#1', kind: 'aria_snapshot', text }, 'aria_snapshot');
  }
  const screenshot = lastRow('screenshot');
  if (screenshot !== undefined) {
    add({ id: 'screenshot#1', kind: 'screenshot', text: 'screenshot of the failing page' }, null);
    rows.set('screenshot#1', screenshot);
  }

  const failedStepAction =
    result.failedStepIndex === null ? null : (spec.steps[result.failedStepIndex]?.action ?? null);
  return {
    candidate,
    rows,
    failed: {
      resultId: candidate.resultId,
      specId: spec.slug,
      specTitle: spec.title,
      failedStepIndex: result.failedStepIndex,
      failedStepAction,
      errorMessage: result.errorMessage ?? `test ${result.status}`,
      urlPath: candidate.urlPath,
      evidence,
      stepStartedAt: iso(window.start),
      stepEndedAt: iso(window.end),
    },
  };
}

/** Lexical tags of a failure for the framework notes (SPEC §8.2). */
function failureTags(result: FailedResult, match: CatalogMatch | null): string[] {
  const text = [result.errorMessage, ...result.evidence.map((item) => item.text)]
    .join(' ')
    .slice(0, 4_000)
    .toLowerCase();
  const tags = new Set(text.match(/[a-z][a-z0-9-]{2,40}/g) ?? []);
  if (result.evidence.some((item) => (item.status ?? 0) >= 500)) tags.add('backend');
  if (match !== null) tags.add(match.ruleId);
  return [...tags];
}

function locationText(location: MappedLocation | undefined): string {
  return location === undefined
    ? 'unknown'
    : `${location.file}:${String(location.line)}:${String(location.column)}`;
}

function uniqueFiles(locations: readonly SourceLocation[]): string[] {
  return [...new Set(locations.map((location) => location.file))].slice(0, 5);
}

/** The observation naming the best mapped location (SPEC §8.3: from the stack, not a guess). */
function locationObservation(location: MappedLocation): Observation {
  return {
    text: clip(
      `The ${location.source} stack maps to ${locationText(location)}${location.functionName === null ? '' : ` (${location.functionName})`} via ${location.via}, confidence ${location.confidence.toFixed(2)}.`,
      300,
    ),
    evidenceIds: [location.evidenceId],
  };
}

export class FailureAnalysis {
  private readonly host: FailureAnalysisHost;
  private readonly catalog = new KnownFailureCatalog();

  constructor(host: FailureAnalysisHost) {
    this.host = host;
  }

  /**
   * Analyzes `candidates` within `signal` (the ANALYZING sub-budget and the run's work signal).
   * Stops between groups once the signal is aborted; findings reported so far are kept.
   */
  async run(
    candidates: readonly AnalysisCandidate[],
    signal: AbortSignal,
    phaseMs: number,
  ): Promise<AnalysisOutcome> {
    const redactor = this.host.redactor();
    const services = this.host.services();
    const bundles = new Map<string, Bundle>();
    for (const candidate of candidates) {
      if (signal.aborted) break;
      bundles.set(candidate.resultId, await buildBundle(candidate, services, redactor));
    }
    const groups = groupFailures([...bundles.values()].map((bundle) => bundle.failed));
    const outcome = { groups: groups.length, catalog: 0, llm: 0, evidenceOnly: 0, notAnalyzed: 0 };
    const paths = this.host.paths;
    const http =
      paths === undefined
        ? undefined
        : new SafeHttpClient({
            allowedOrigins: this.host.origins,
            loopbackOnly: this.host.loopbackOnly,
          });
    const mapper =
      paths === undefined || http === undefined
        ? undefined
        : new StackMapper({
            pathPolicy: paths,
            origins: this.host.origins,
            http,
            redact: (text) => this.host.redactor().redact(text),
            signal,
          });
    const critic = paths === undefined ? undefined : new FindingCritic({ pathPolicy: paths });
    const phaseStart = performance.now();
    let exhaustedLogged = false;
    try {
      for (const [index, group] of groups.entries()) {
        if (signal.aborted) {
          outcome.notAnalyzed = groups.length - index;
          break;
        }
        const bundle = bundles.get(group.representative.resultId);
        if (bundle === undefined) continue;
        const located = await this.locate(mapper, group, services);
        const failed: FailedResult = {
          ...group.representative,
          evidence: [...group.representative.evidence, ...(located?.stackEvidence ?? [])],
        };
        const enriched: FailureGroup = { ...group, representative: failed };
        const match = this.catalog.diagnose(enriched);
        if (match !== null) {
          this.reportCatalog(bundle, enriched, match, located);
          outcome.catalog += 1;
          continue;
        }
        const input = {
          group: enriched,
          locations: located?.locations ?? [],
          excerpts: located?.excerpts ?? ([] as readonly SourceExcerpt[]),
          frameworkNotes: this.catalog.frameworkNotes(
            failureTags(failed, null),
            this.host.frameworks,
          ),
        };
        let analyzed: AnalyzeOutcome | null = null;
        let failure: LlmFailure = NO_MODEL;
        const availability = await this.host.analysisAvailability();
        if (availability === 'ready') {
          analyzed = await this.host.analyze({ ...input, signal, phaseMs, phaseStart });
        } else if (availability === 'no_calls') {
          failure = NO_CALL_LEFT;
          if (!exhaustedLogged) {
            exhaustedLogged = true;
            this.host.log(
              'info',
              'no LLM call left for failure analysis; the remaining failures are reported from their evidence',
            );
          }
        }
        if (aborted(signal) && analyzed?.source !== 'llm') {
          // Stopped during the call: nothing new is reported for this group or the rest.
          outcome.notAnalyzed = groups.length - index;
          break;
        }
        const draft =
          analyzed?.draft ??
          fallbackFinding(input, this.host.redactor(), analyzed?.failure ?? failure);
        const fromModel = analyzed?.source === 'llm';
        if (fromModel) outcome.llm += 1;
        else outcome.evidenceOnly += 1;
        await this.reportDraft(bundle, enriched, draft, located, critic, {
          analysis: fromModel ? 'llm' : 'evidence',
          failure: fromModel ? null : (analyzed?.failure ?? failure),
        });
      }
    } finally {
      await http?.close().catch(() => undefined);
    }
    return outcome;
  }

  private async locate(
    mapper: StackMapper | undefined,
    group: FailureGroup,
    services: readonly ServiceOutput[],
  ): Promise<StackMapResult | null> {
    if (mapper === undefined) return null;
    try {
      return await mapper.locate(group.representative, services);
    } catch (error) {
      this.host.log(
        'warn',
        `stack mapping failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** Stores the correlated stacks as `stack` evidence of the result and maps their ids. */
  private storeStacks(bundle: Bundle, located: StackMapResult | null): void {
    const stacks = located?.stackEvidence ?? [];
    if (stacks.length === 0) return;
    const rows = stacks.map((item) => ({
      kind: 'stack' as const,
      pathOrJson: JSON.stringify({
        id: item.id,
        service: item.service ?? null,
        text: item.text,
        locations: (located?.locations ?? [])
          .filter((location) => location.evidenceId === item.id)
          .map(({ file, line, column, source, via, confidence }) => ({
            file,
            line,
            column,
            source,
            via,
            confidence,
          })),
      }),
    }));
    const ids = this.host.insertEvidence(bundle.candidate.resultId, rows);
    stacks.forEach((item, index) => {
      const id = ids[index];
      if (id !== undefined) bundle.rows.set(item.id, id);
    });
  }

  /** Stores the service stderr lines of the bundle as one `stderr` row and maps their ids. */
  private storeStderr(bundle: Bundle): void {
    const lines = bundle.failed.evidence.filter((item) => item.kind === 'stderr');
    if (lines.length === 0 || lines.every((item) => bundle.rows.has(item.id))) return;
    const [id] = this.host.insertEvidence(bundle.candidate.resultId, [
      {
        kind: 'stderr',
        pathOrJson: JSON.stringify(
          lines.map((item) => ({ id: item.id, service: item.service ?? null, text: item.text })),
        ),
      },
    ]);
    if (id === undefined) return;
    for (const item of lines) bundle.rows.set(item.id, id);
  }

  /** Observation ids as stored evidence ids; an observation without any keeps its bundle ids. */
  private mapObservations(bundle: Bundle, observations: readonly Observation[]): Observation[] {
    return observations.slice(0, OBSERVATIONS_MAX).map((observation) => {
      const mapped = [
        ...new Set(
          observation.evidenceIds
            .map((id) => bundle.rows.get(id))
            .filter((id): id is string => id !== undefined),
        ),
      ].slice(0, IDS_PER_OBSERVATION);
      return {
        text: clip(observation.text, 300),
        evidenceIds: mapped.length > 0 ? mapped : observation.evidenceIds.slice(0, 5),
      };
    });
  }

  private withLocation(
    observations: readonly Observation[],
    located: StackMapResult | null,
  ): Observation[] {
    const top = located?.locations[0];
    if (top === undefined) return [...observations];
    const mapped = locationObservation(top);
    return [...observations.slice(0, OBSERVATIONS_MAX - 1), mapped];
  }

  private locationNotes(located: StackMapResult | null): {
    readonly location: string;
    readonly locations: unknown[];
    readonly serverErrors: unknown[];
    readonly ambiguous: boolean;
  } {
    const locations = located?.locations ?? [];
    const serverErrors = located?.serverErrors ?? [];
    return {
      location: locationText(locations[0]),
      locations: locations.map(({ file, line, column, source, via, confidence, evidenceId }) => ({
        file,
        line,
        column,
        source,
        via,
        confidence,
        evidenceId,
      })),
      serverErrors: serverErrors.map((entry) => ({ ...entry })),
      ambiguous: serverErrors.some(
        (entry) => entry.outcome === 'located' && entry.correlation === 'one-of-several',
      ),
    };
  }

  private reportCatalog(
    bundle: Bundle,
    group: FailureGroup,
    match: CatalogMatch,
    located: StackMapResult | null,
  ): void {
    this.storeStacks(bundle, located);
    this.storeStderr(bundle);
    const notes = this.locationNotes(located);
    const confidence = notes.ambiguous
      ? Math.min(CATALOG_CONFIDENCE, AMBIGUOUS_STACK_CAP)
      : CATALOG_CONFIDENCE;
    const evidenceMap = Object.fromEntries(bundle.rows);
    const finding: Finding = {
      id: randomUUID(),
      runId: this.host.runId,
      resultId: bundle.candidate.resultId,
      pageId: null,
      source: 'catalog',
      severity: match.severity,
      confidence,
      category: match.category,
      title: clip(match.title, TITLE_MAX),
      observations: this.mapObservations(bundle, this.withLocation(match.observations, located)),
      hypothesis: clip(match.rootCause, 600),
      recommendation: clip(match.recommendation, 600),
      reproductionSteps: this.reproduction(group),
      patchDiff: null,
      patchStatus: 'none',
      files: uniqueFiles(located?.locations ?? []),
      critic: {
        analysis: 'catalog',
        ruleId: match.ruleId,
        location: notes.location,
        locations: notes.locations,
        serverErrors: notes.serverErrors,
        results: group.results.map((result) => result.resultId),
        evidenceMap,
      } as Finding['critic'],
      groupKey: group.groupKey,
      ruleId: match.ruleId,
      target: bundle.candidate.target,
    };
    this.host.report(finding, notes.location);
  }

  private reproduction(group: FailureGroup): string[] {
    const steps = group.representative.evidence
      .filter((item) => item.kind === 'step')
      .map((item) => clip(item.text, 200))
      .slice(0, 10);
    return steps.length > 0
      ? steps
      : [
          clip(
            `Open ${group.representative.urlPath} and run "${group.representative.specTitle}"`,
            200,
          ),
        ];
  }

  private async reportDraft(
    bundle: Bundle,
    group: FailureGroup,
    draft: FindingDraft,
    located: StackMapResult | null,
    critic: FindingCritic | undefined,
    meta: { readonly analysis: 'llm' | 'evidence'; readonly failure: LlmFailure | null },
  ): Promise<void> {
    const evidence = group.representative.evidence;
    let reviewed: CriticResult | null = null;
    if (critic !== undefined) {
      try {
        reviewed = await critic.review(draft, evidence);
      } catch (error) {
        this.host.log(
          'warn',
          `the finding critic failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.storeStacks(bundle, located);
    this.storeStderr(bundle);
    const notes = this.locationNotes(located);
    const checked = reviewed?.finding ?? {
      ...draft,
      // Nothing can be verified without a workspace: no file and no patch are kept.
      affectedFiles: [],
      patch: undefined,
    };
    let confidence = reviewed?.finding.confidence ?? Math.min(draft.confidence, 0.5);
    if (notes.ambiguous) confidence = Math.min(confidence, AMBIGUOUS_STACK_CAP);
    const observations = this.mapObservations(
      bundle,
      this.withLocation(
        checked.observations.length > 0
          ? checked.observations
          : evidence
              .filter((item) => item.kind === 'step')
              .slice(-1)
              .map((item) => ({ text: clip(item.text, 300), evidenceIds: [item.id] })),
        located,
      ),
    );
    const finding: Finding = {
      id: randomUUID(),
      runId: this.host.runId,
      resultId: bundle.candidate.resultId,
      pageId: null,
      // A model answer is an `llm` finding; the evidence-only diagnosis is the runner's own.
      source: meta.analysis === 'llm' ? 'llm' : 'runner',
      severity: checked.severity,
      confidence: Math.round(confidence * 1000) / 1000,
      category: checked.category,
      title: clip(checked.title, TITLE_MAX),
      observations,
      hypothesis: clip(checked.hypothesis, 600),
      recommendation: clip(checked.recommendation, 600),
      reproductionSteps: checked.reproductionSteps.map((step) => clip(step, 200)).slice(0, 10),
      patchDiff: reviewed === null ? null : (reviewed.finding.patch ?? null),
      patchStatus: reviewed?.patchStatus ?? 'none',
      files: [...checked.affectedFiles],
      critic: {
        analysis: meta.analysis,
        ...(meta.failure === null ? {} : { failure: meta.failure.kind }),
        critic: reviewed === null ? null : (JSON.parse(reviewed.criticJson) as unknown),
        location: notes.location,
        locations: notes.locations,
        serverErrors: notes.serverErrors,
        results: group.results.map((result) => result.resultId),
        evidenceMap: Object.fromEntries(bundle.rows),
      } as Finding['critic'],
      groupKey: group.groupKey,
      ruleId: null,
      target: bundle.candidate.target,
    };
    this.host.report(finding, notes.location);
  }
}
