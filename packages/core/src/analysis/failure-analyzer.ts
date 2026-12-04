// FailureAnalyzer (SPEC §8.1, §8.4): one `analyze_failure` call per failure group the catalog did
// not diagnose. The model sees a token-budgeted context built from the group's representative
// result: the failing step and the two before it, the error, a truncated ARIA snapshot, the
// console tail, failed requests (status plus the first 300 characters of the body), mapped stack
// frames and source excerpts around each mapped location. Every evidence item carries its stable
// ID, every piece is redacted before it is truncated, and the whole context is wrapped as
// untrusted data. A parse failure gets one debited retry; after that, or when no call can be made,
// the analyzer returns a deterministic low-confidence finding built from the evidence alone.
import {
  DEFAULT_MAX_INPUT_TOKENS,
  promptPairHash,
  promptTokens,
  streamCall,
  type CallOutcome,
  type LlmCallContext,
  type LlmCallRecord,
  type LlmFailure,
} from '../ai/planner.js';
import { PromptRegistry } from '../ai/prompts/registry.js';
import type { ChatMessage } from '../ai/provider.js';
import type { Redactor } from '../security/redactor.js';
import type { EvidenceItem, FailedResult, FailureGroup, SourceLocation } from './failure-types.js';
import {
  FINDING_SCHEMA_NAME,
  LlmFindingSchema,
  parseFindingDraft,
  type FindingDraft,
  type LlmObservation,
} from './finding-schema.js';

/** Output budget of one analyze call. */
export const ANALYZE_MAX_OUTPUT_TOKENS = 2_048;
/** Confidence of the deterministic fallback finding. */
export const FALLBACK_CONFIDENCE = 0.2;
/** Characters of a failed request's body the model sees (SPEC §8.4). */
export const REQUEST_BODY_CHARS = 300;
/** Lines kept on each side of a mapped location at most (SPEC §8.3). */
export const EXCERPT_RADIUS = 40;

/** Source lines around one mapped location, read through PathPolicy by the caller. */
export interface SourceExcerpt {
  /** Workspace-relative path, verified through PathPolicy. */
  readonly file: string;
  /** 1-based number of the first line of `text`. */
  readonly startLine: number;
  /** The mapped line the excerpt is centred on. */
  readonly focusLine: number;
  readonly text: string;
}

/** What the analyzer needs about one group, besides the call context. */
export interface FailureContextInput {
  readonly group: FailureGroup;
  readonly locations: readonly SourceLocation[];
  readonly excerpts: readonly SourceExcerpt[];
  /** Short framework notes selected by tag overlap (SPEC §8.2). */
  readonly frameworkNotes: readonly string[];
}

export interface AnalyzeGroupOptions extends LlmCallContext, FailureContextInput {
  /** Calls that must stay available after this group; the parse retry respects them. */
  readonly reserveAfter?: number;
}

export interface AnalyzeOutcome {
  /** `llm` when the model's answer validated, `fallback` for the deterministic finding. */
  readonly source: 'llm' | 'fallback';
  readonly draft: FindingDraft;
  /** Why the fallback was taken; null for an `llm` draft. */
  readonly failure: LlmFailure | null;
  /** One `ai_runs` record per request that was sent. */
  readonly calls: readonly LlmCallRecord[];
  /** The evidence IDs the model was shown. */
  readonly evidenceIds: readonly string[];
}

/** The rendered failure context and the evidence IDs it shows. */
export interface FailureContext {
  readonly text: string;
  readonly evidenceIds: readonly string[];
}

// ---------------------------------------------------------------- context

interface ContextCaps {
  readonly errorChars: number;
  readonly ariaChars: number;
  readonly consoleLines: number;
  readonly requests: number;
  readonly stderrLines: number;
  readonly stacks: number;
  readonly excerptRadius: number;
  readonly notes: number;
  readonly relatedTests: number;
}

/** From the full context down to the essentials; the first level that fits the budget is used. */
const LEVELS: readonly ContextCaps[] = [
  {
    errorChars: 2_000,
    ariaChars: 4_000,
    consoleLines: 20,
    requests: 10,
    stderrLines: 10,
    stacks: 5,
    excerptRadius: EXCERPT_RADIUS,
    notes: 5,
    relatedTests: 5,
  },
  {
    errorChars: 2_000,
    ariaChars: 1_500,
    consoleLines: 20,
    requests: 10,
    stderrLines: 10,
    stacks: 5,
    excerptRadius: EXCERPT_RADIUS,
    notes: 5,
    relatedTests: 5,
  },
  {
    errorChars: 1_200,
    ariaChars: 1_500,
    consoleLines: 10,
    requests: 5,
    stderrLines: 5,
    stacks: 3,
    excerptRadius: 15,
    notes: 3,
    relatedTests: 3,
  },
  {
    errorChars: 800,
    ariaChars: 500,
    consoleLines: 5,
    requests: 3,
    stderrLines: 3,
    stacks: 2,
    excerptRadius: 5,
    notes: 1,
    relatedTests: 0,
  },
  {
    errorChars: 400,
    ariaChars: 0,
    consoleLines: 2,
    requests: 2,
    stderrLines: 1,
    stacks: 1,
    excerptRadius: 0,
    notes: 0,
    relatedTests: 0,
  },
];

const ITEM_CHARS: Readonly<Record<EvidenceItem['kind'], number>> = {
  console: 500,
  page_error: 800,
  http_response: REQUEST_BODY_CHARS,
  transport_failure: 300,
  stderr: 600,
  stack: 1_500,
  aria_snapshot: 4_000,
  screenshot: 0,
  step: 300,
};

const CONTEXT_OMITTED = 'Failure context omitted (context budget)';

function clip(text: string, max: number): string {
  if (max <= 0) return '';
  return text.length <= max ? text : `${text.slice(0, max)} [truncated]`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The step evidence of the failing step and the two before it. */
function failingSteps(result: FailedResult): EvidenceItem[] {
  const steps = result.evidence.filter((item) => item.kind === 'step');
  const index = result.failedStepIndex;
  if (index !== null && index >= 0 && index < steps.length) {
    return steps.slice(Math.max(0, index - 2), index + 1);
  }
  return steps.slice(-3);
}

function isFailedRequest(item: EvidenceItem): boolean {
  if (item.kind === 'transport_failure') return true;
  return item.kind === 'http_response' && (item.status === undefined || item.status >= 400);
}

function requestLine(item: EvidenceItem, redact: (text: string) => string): string {
  const url = item.url === undefined ? '' : ` ${redact(item.url)}`;
  if (item.kind === 'transport_failure') {
    return `[${item.id}] transport failure${url}: ${clip(oneLine(redact(item.text)), ITEM_CHARS.transport_failure)}`;
  }
  const status = item.status === undefined ? 'HTTP ?' : `HTTP ${String(item.status)}`;
  const body = clip(redact(item.text), REQUEST_BODY_CHARS);
  return `[${item.id}] ${status}${url}${body === '' ? '' : `, body: ${oneLine(body)}`}`;
}

function excerptLines(
  excerpt: SourceExcerpt,
  radius: number,
  redact: (t: string) => string,
): string {
  const lines = redact(excerpt.text).split(/\r\n|\r|\n/);
  const focus = excerpt.focusLine - excerpt.startLine;
  const from = Math.max(0, focus - radius);
  const to = Math.min(lines.length, focus + radius + 1);
  if (from >= to) return '';
  const first = excerpt.startLine + from;
  const last = excerpt.startLine + to - 1;
  return [
    `File ${redact(excerpt.file)}, lines ${String(first)}-${String(last)} (mapped line ${String(excerpt.focusLine)}):`,
    ...lines.slice(from, to),
  ].join('\n');
}

function renderContext(
  input: FailureContextInput,
  caps: ContextCaps,
  redactor: Redactor,
): FailureContext {
  const redact = (text: string): string => redactor.redact(text);
  const result = input.group.representative;
  const shown: string[] = [];
  const show = (item: EvidenceItem): string => {
    if (!shown.includes(item.id)) shown.push(item.id);
    return item.id;
  };
  const out: string[] = [];

  out.push(`Test: ${oneLine(redact(result.specTitle))}`);
  out.push(`Page path: ${redact(result.urlPath)}`);
  if (result.failedStepIndex !== null || result.failedStepAction !== null) {
    const index = result.failedStepIndex === null ? '?' : String(result.failedStepIndex + 1);
    out.push(`Failing step: #${index} ${result.failedStepAction ?? 'unknown action'}`);
  }
  out.push(`Error: ${clip(redact(result.errorMessage), caps.errorChars)}`);
  const related = input.group.results.filter((entry) => entry.resultId !== result.resultId);
  if (related.length > 0) {
    out.push(`Other failing tests with the same error (${String(related.length)}):`);
    for (const entry of related.slice(0, caps.relatedTests)) {
      out.push(`- ${oneLine(redact(entry.specTitle))}`);
    }
  }

  const steps = failingSteps(result);
  if (steps.length > 0) {
    out.push('', 'Steps (the failing step last):');
    for (const step of steps) {
      out.push(`[${show(step)}] ${clip(oneLine(redact(step.text)), ITEM_CHARS.step)}`);
    }
  }

  const requests = result.evidence.filter(isFailedRequest).slice(0, caps.requests);
  if (requests.length > 0) {
    out.push('', 'Failed requests:');
    for (const item of requests) {
      show(item);
      out.push(requestLine(item, redact));
    }
  }

  const consoleTail = result.evidence
    .filter((item) => item.kind === 'console' || item.kind === 'page_error')
    .slice(-caps.consoleLines);
  if (caps.consoleLines > 0 && consoleTail.length > 0) {
    out.push('', 'Console and page errors (most recent last):');
    for (const item of consoleTail) {
      const kind = item.kind === 'page_error' ? 'page error' : 'console';
      out.push(`[${show(item)}] ${kind}: ${clip(redact(item.text), ITEM_CHARS[item.kind])}`);
    }
  }

  const stderr = result.evidence.filter((item) => item.kind === 'stderr').slice(-caps.stderrLines);
  if (caps.stderrLines > 0 && stderr.length > 0) {
    out.push('', 'Server stderr (most recent last):');
    for (const item of stderr) {
      const service = item.service === undefined ? '' : ` ${redact(item.service)}`;
      out.push(`[${show(item)}]${service}: ${clip(redact(item.text), ITEM_CHARS.stderr)}`);
    }
  }

  const stacks = result.evidence.filter((item) => item.kind === 'stack').slice(0, caps.stacks);
  if (caps.stacks > 0 && stacks.length > 0) {
    out.push('', 'Stack traces:');
    for (const item of stacks)
      out.push(`[${show(item)}] ${clip(redact(item.text), ITEM_CHARS.stack)}`);
  }

  const aria = result.evidence.filter((item) => item.kind === 'aria_snapshot').at(-1);
  if (aria !== undefined && caps.ariaChars > 0) {
    out.push('', `ARIA snapshot [${show(aria)}]:`, clip(redact(aria.text), caps.ariaChars));
  }

  if (input.locations.length > 0) {
    out.push('', 'Mapped source locations:');
    for (const location of input.locations) {
      out.push(
        `- ${redact(location.file)}:${String(location.line)}:${String(location.column)} (via ${location.via}, confidence ${location.confidence.toFixed(2)})`,
      );
    }
  } else {
    out.push('', 'Mapped source locations: unknown');
  }

  if (caps.excerptRadius > 0) {
    const excerpts = input.excerpts
      .map((excerpt) => excerptLines(excerpt, caps.excerptRadius, redact))
      .filter((text) => text !== '');
    if (excerpts.length > 0) out.push('', 'Source excerpts:', ...excerpts.flatMap((e) => [e, '']));
  }

  const notes = input.frameworkNotes.slice(0, caps.notes);
  if (notes.length > 0) {
    out.push('', 'Framework notes:');
    for (const note of notes) out.push(`- ${oneLine(redact(note))}`);
  }

  return { text: out.join('\n').trimEnd(), evidenceIds: shown };
}

// ---------------------------------------------------------------- fallback

function firstLine(text: string): string {
  return oneLine(text.split(/\r\n|\r|\n/)[0] ?? '');
}

function fallbackCategory(evidence: readonly EvidenceItem[]): FindingDraft['category'] {
  const statuses = evidence
    .filter((item) => item.kind === 'http_response')
    .map((item) => item.status ?? 0);
  if (statuses.some((status) => status === 401 || status === 403)) return 'auth';
  if (
    statuses.some((status) => status >= 500) ||
    evidence.some((item) => item.kind === 'transport_failure' || item.kind === 'stderr')
  ) {
    return 'backend';
  }
  if (evidence.some((item) => item.kind === 'page_error')) return 'frontend';
  return 'functional';
}

/**
 * The deterministic finding used when no model answer is available: it restates the recorded
 * evidence, cites it, and proposes no patch. Its confidence is {@link FALLBACK_CONFIDENCE}.
 */
export function fallbackFinding(
  input: FailureContextInput,
  redactor: Redactor,
  failure: LlmFailure | null,
): FindingDraft {
  const redact = (text: string): string => redactor.redact(text);
  const result = input.group.representative;
  const evidence = result.evidence;
  const observations: LlmObservation[] = [];
  const steps = failingSteps(result);
  const failing = steps.at(-1);
  const error = clip(firstLine(redact(result.errorMessage)), 240);
  if (failing !== undefined) {
    observations.push({ text: `The failing step reported: ${error}`, evidenceIds: [failing.id] });
  }
  const requests = evidence.filter(isFailedRequest).slice(0, 3);
  if (requests.length > 0) {
    observations.push({
      text: `${String(evidence.filter(isFailedRequest).length)} request(s) failed during the test.`,
      evidenceIds: requests.map((item) => item.id),
    });
  }
  const pageErrors = evidence.filter((item) => item.kind === 'page_error').slice(0, 3);
  if (pageErrors.length > 0) {
    observations.push({
      text: `The page threw: ${clip(firstLine(redact(pageErrors[0]?.text ?? '')), 240)}`,
      evidenceIds: pageErrors.map((item) => item.id),
    });
  }
  const stderr = evidence.filter((item) => item.kind === 'stderr').slice(-3);
  if (stderr.length > 0) {
    observations.push({
      text: 'The server wrote to stderr while the test ran.',
      evidenceIds: stderr.map((item) => item.id),
    });
  }
  const files = [...input.locations]
    .sort((a, b) => b.confidence - a.confidence)
    .map((location) => location.file)
    .filter((file, index, all) => all.indexOf(file) === index)
    .slice(0, 5);
  const reason =
    failure === null ? 'no model answer' : `${failure.kind}: ${clip(redact(failure.message), 160)}`;
  const reproductionSteps = steps.map((step) => clip(oneLine(redact(step.text)), 186)).slice(0, 10);
  return {
    title: clip(`Test failed: ${error === '' ? oneLine(redact(result.specTitle)) : error}`, 86),
    severity: fallbackCategory(evidence) === 'functional' ? 'medium' : 'high',
    confidence: FALLBACK_CONFIDENCE,
    category: fallbackCategory(evidence),
    observations,
    hypothesis: clip(
      `No model diagnosis is available (${reason}); this finding only restates the recorded evidence.`,
      580,
    ),
    affectedFiles: files,
    recommendation:
      files.length > 0
        ? 'Inspect the cited evidence and the mapped source locations to find the root cause.'
        : 'Inspect the cited evidence; no source location could be mapped for this failure.',
    reproductionSteps:
      reproductionSteps.length > 0
        ? reproductionSteps
        : [
            clip(
              `Open ${redact(result.urlPath)} and run "${oneLine(redact(result.specTitle))}"`,
              186,
            ),
          ],
  };
}

// ---------------------------------------------------------------- analyzer

export class FailureAnalyzer {
  private readonly registry: PromptRegistry;

  constructor(registry: PromptRegistry = new PromptRegistry()) {
    this.registry = registry;
  }

  /** The prompt hash recorded in `ai_runs` for analyze calls. */
  get promptHash(): string {
    return promptPairHash(this.registry, 'analyzer.system', 'analyzer.user');
  }

  private render(context: FailureContext): ChatMessage[] {
    return [
      { role: 'system', content: this.registry.render('analyzer.system', {}) },
      {
        role: 'user',
        content: this.registry.render('analyzer.user', {
          evidenceIds: context.evidenceIds.length === 0 ? 'none' : context.evidenceIds.join(', '),
          failureContext: context.text,
        }),
      },
    ];
  }

  /**
   * The redacted messages of an analyze call, with the context reduced level by level until the
   * whole rendered prompt fits `maxInputTokens` (SPEC §3.5); as a last resort the context text is
   * cut.
   */
  build(
    input: FailureContextInput,
    redactor: Redactor,
    maxInputTokens: number = DEFAULT_MAX_INPUT_TOKENS,
  ): { readonly messages: ChatMessage[]; readonly context: FailureContext } {
    let context: FailureContext = { text: CONTEXT_OMITTED, evidenceIds: [] };
    for (const caps of LEVELS) {
      context = renderContext(input, caps, redactor);
      const messages = this.render(context);
      if (promptTokens(messages) <= maxInputTokens) return { messages, context };
    }
    // Cut the smallest level's text until the whole prompt fits; IDs whose line was cut go too.
    const full = context;
    let chars = full.text.length;
    for (let round = 0; round < 8 && chars > 0; round += 1) {
      const over =
        promptTokens(this.render({ ...full, text: full.text.slice(0, chars) })) - maxInputTokens;
      if (over <= 0) {
        const text = `${full.text.slice(0, chars)}\n[context truncated]`;
        const evidenceIds = full.evidenceIds.filter((id) => text.includes(`[${id}]`));
        const cut: FailureContext = { text, evidenceIds };
        return { messages: this.render(cut), context: cut };
      }
      chars -= over * 4 + 64;
    }
    const omitted: FailureContext = { text: CONTEXT_OMITTED, evidenceIds: [] };
    return { messages: this.render(omitted), context: omitted };
  }

  /**
   * One analyze call for a group; a parse failure gets one debited retry when the counter allows
   * it. Never throws for provider failures: they end in the deterministic fallback finding.
   */
  async analyze(options: AnalyzeGroupOptions): Promise<AnalyzeOutcome> {
    const { messages, context } = this.build(options, options.redactor, options.maxInputTokens);
    const calls: LlmCallRecord[] = [];
    let retryOf: string | null = null;
    let failure: LlmFailure = { kind: 'budget', message: 'no LLM call left for failure analysis' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reserve = Math.max(0, options.reserveAfter ?? 0);
      if (options.budget.remaining < 1) break;
      if (attempt > 0 && options.budget.remaining < 1 + reserve) break;
      const outcome: CallOutcome = await streamCall(options, {
        purpose: 'analyze_failure',
        schemaName: FINDING_SCHEMA_NAME,
        schema: LlmFindingSchema,
        messages,
        promptHash: this.promptHash,
        maxOutputTokens: ANALYZE_MAX_OUTPUT_TOKENS,
        retryOf,
        parseOk: (text, streamFailure) =>
          streamFailure === null && parseFindingDraft(text) !== null,
      });
      if (outcome.record !== null) calls.push(outcome.record);
      const draft = outcome.failure === null ? parseFindingDraft(outcome.text) : null;
      if (draft !== null) {
        return { source: 'llm', draft, failure: null, calls, evidenceIds: context.evidenceIds };
      }
      failure = outcome.failure ?? {
        kind: 'parse',
        message: 'the finding did not match the schema',
      };
      // Only an answer that did not parse is retried; a provider failure is not.
      if (failure.kind !== 'parse' || outcome.record === null) break;
      retryOf = outcome.record.id;
    }
    return {
      source: 'fallback',
      draft: fallbackFinding(options, options.redactor, failure),
      failure,
      calls,
      evidenceIds: context.evidenceIds,
    };
  }
}

/** Analyzes one failure group with the default prompt registry. */
export function analyzeGroup(options: AnalyzeGroupOptions): Promise<AnalyzeOutcome> {
  return new FailureAnalyzer().analyze(options);
}
