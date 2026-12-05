// OpenAPI smoke in a run (SPEC §9.4). The stage locates documents on the run's service origins
// (well-known paths, OriginSet only) and in the workspace (PathPolicy), parses them with the safe
// parser, and decides per service origin which GET operations may run:
//
// - a service this run launched from a trusted workspace (managed launch): every eligible GET;
// - an attached or reused service: the approval stored for the project and origin; without one
//   the run asks (`approve`, with the checklist) while its other tests keep running, stores the
//   answer, and runs nothing for that origin when no answer comes (the next run asks again).
//
// `api_get` specs then execute through `runApiGetSpec`, which re-reads the origin and the stored
// approval before every execution, so a withdrawn approval or an origin missing from this run's
// OriginSet skips a kept spec with its reason.

import type {
  OpenApiApprovalRequest,
  OpenApiApprovalStatus,
  OpenApiSummary,
  TestSpec,
} from '@verdict/shared';
import { isAborted } from '../browser/abort.js';
import type { SpecResult } from '../browser/index.js';
import type { DatabaseService } from '../db/database.js';
import { normaliseOrigin, type OriginSet } from '../network/origin-set.js';
import { SafeHttpClient, type SafeHttpClientOptions } from '../network/safe-http-client.js';
import { OpenApiApprovalStore } from '../openapi/approval-store.js';
import {
  buildApiGetSpecs,
  buildApprovalChecklist,
  type ApiGetCandidate,
  type OpenApiApprovalMode,
} from '../openapi/factory.js';
import { OPENAPI_MAX_API_GET_SPECS } from '../openapi/limits.js';
import { locateOpenApi } from '../openapi/locator.js';
import { parseOpenApi } from '../openapi/parser.js';
import { parseSchemaRef } from '../openapi/responses.js';
import { runApiGetSpec, type ApiGetResult } from '../openapi/runner.js';
import type { ParsedOpenApi } from '../openapi/types.js';
import type { PathPolicy } from '../policy/path-policy.js';
import { raceAbort } from './run-helpers.js';

/**
 * Asks to approve the GET operations of an attached or reused service: the approved keys, or
 * `null` to run none of them this time (nothing is stored).
 */
export type OpenApiApprovalPrompt = (
  request: OpenApiApprovalRequest,
  signal: AbortSignal,
) => Promise<readonly string[] | null>;

export function eligibleOpenApiKeys(request: OpenApiApprovalRequest): ReadonlySet<string> {
  return new Set(
    request.checklist.filter((entry) => entry.ineligible === null).map((entry) => entry.key),
  );
}

export interface OpenApiStageOptions {
  readonly db: DatabaseService;
  readonly projectId: string;
  readonly origins: OriginSet;
  /** Workspace access for workspace documents; absent without a project folder. */
  readonly paths: PathPolicy | undefined;
  /** Connections only to loopback addresses (managed runs and loopback attach targets). */
  readonly loopbackOnly: boolean;
  /** Resolver and connector of a run whose attach host is pinned. */
  readonly fetch?: Pick<SafeHttpClientOptions, 'resolveHost' | 'createConnector'>;
  /** Service origins this run launched from a trusted workspace: every eligible GET runs. */
  readonly managedOrigins: ReadonlySet<string>;
  /** Origins whose well-known paths are probed (running services and the entry origin). */
  readonly serviceOrigins: readonly string[];
  /** Verified API origin, or the entry when no API is planned. Null when the API failed. */
  readonly workspaceOrigin: string | null;
  readonly redact: (text: string) => string;
  readonly log: (level: 'info' | 'warn', text: string, approval?: OpenApiApprovalRequest) => void;
  /** Without it, an origin without a stored approval runs nothing (reported, asked next run). */
  readonly approve?: OpenApiApprovalPrompt;
  readonly now?: () => number;
}

/** One `api_get` spec as a runner result the orchestrator records like any other. */
export function apiResultAsSpecResult(result: ApiGetResult): SpecResult {
  return {
    slug: result.slug,
    status: result.status,
    cancelled: result.cancelled,
    durationMs: result.durationMs,
    failedStepIndex: result.failedStepIndex,
    errorMessage: result.errorMessage,
    actionHistory: result.actionHistory,
    finalUrl: result.finalUrl,
    documentStatus: result.httpStatus,
    pageErrors: [],
    consoleErrors: [],
    httpErrors: [],
    transportFailures: [],
    blocked: [],
    evidence: [],
  };
}

/** Whether a spec is an OpenAPI `api_get` spec (executed without a browser). */
export function isApiGetSpec(spec: TestSpec): boolean {
  return spec.steps.some((step) => step.action === 'api_get');
}

export function apiGetOrigin(spec: TestSpec): string | null {
  const step = spec.steps[0];
  if (spec.steps.length !== 1 || step?.action !== 'api_get' || step.schemaRef === undefined) {
    return null;
  }
  return parseSchemaRef(step.schemaRef)?.origin ?? null;
}

export class OpenApiRunStage {
  private readonly options: OpenApiStageOptions;
  private readonly store: OpenApiApprovalStore;
  private readonly client: SafeHttpClient;
  private readonly documents = new Map<string, ParsedOpenApi>();
  private readonly statuses = new Map<string, OpenApiApprovalStatus>();
  private specs = 0;

  constructor(options: OpenApiStageOptions) {
    this.options = options;
    this.store = new OpenApiApprovalStore(options.db, options.now);
    this.client = new SafeHttpClient({
      allowedOrigins: options.origins,
      loopbackOnly: options.loopbackOnly,
      ...options.fetch,
    });
  }

  /**
   * Finds and parses the documents (bounded by `locateSignal`), then decides each origin in turn and
   * hands its specs to `onCandidates`. Kept specs with a document wait for their origin's
   * decision. Approval questions wait at most until `approvalSignal` aborts.
   */
  async prepare(input: {
    readonly locateSignal: AbortSignal;
    readonly runSignal: AbortSignal;
    readonly approvalSignal: AbortSignal;
    readonly onCandidates: (candidates: readonly ApiGetCandidate[]) => void;
    readonly located: (origins: ReadonlySet<string>) => void;
    readonly decided: (origin: string) => void;
  }): Promise<void> {
    try {
      await this.locate(input.locateSignal);
    } catch (error) {
      if (!input.locateSignal.aborted) throw error;
    }
    if (input.runSignal.aborted) return;
    input.located(new Set(this.documents.keys()));
    let room = OPENAPI_MAX_API_GET_SPECS;
    for (const [origin, document] of this.documents) {
      const mode = await this.decide(origin, document, input.approvalSignal, input.runSignal);
      if (isAborted(input.runSignal)) return;
      input.decided(origin);
      if (mode === null) continue;
      const built = buildApiGetSpecs(document, { origin, approval: mode, maxSpecs: room });
      room -= built.candidates.length;
      if (built.truncated > 0) {
        this.options.log(
          'info',
          `${String(built.truncated)} OpenAPI operation(s) of ${origin} not tested: at most ${String(OPENAPI_MAX_API_GET_SPECS)} api_get specs per run`,
        );
      }
      if (built.candidates.length > 0) input.onCandidates(built.candidates);
    }
  }

  /** Counts a spec admitted to the run (new or kept). */
  admitted(): void {
    this.specs += 1;
  }

  /** The approval mode of an origin, read at every execution (SPEC §9.4). */
  approvalFor(origin: string): OpenApiApprovalMode {
    const normalised = normaliseOrigin(origin);
    if (this.options.managedOrigins.has(normalised)) return { kind: 'all' };
    return this.store.modeFor(this.options.projectId, normalised);
  }

  /** Runs one `api_get` spec against this run's OriginSet, approvals and documents. */
  run(spec: TestSpec, signal: AbortSignal): Promise<ApiGetResult> {
    return runApiGetSpec(
      spec,
      {
        originSet: this.options.origins,
        client: this.client,
        approvalFor: (origin) => this.approvalFor(origin),
        documentFor: (origin) => this.documents.get(normaliseOrigin(origin)) ?? null,
        redact: this.options.redact,
      },
      signal,
    );
  }

  summary(): OpenApiSummary | undefined {
    if (this.documents.size === 0 && this.specs === 0) return undefined;
    return {
      documents: this.documents.size,
      specs: this.specs,
      approvals: [...this.statuses].map(([origin, status]) => ({ origin, status })),
    };
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }

  private async locate(signal: AbortSignal): Promise<void> {
    const { options } = this;
    signal.throwIfAborted();
    const located = await raceAbort(
      locateOpenApi({
        ...(options.paths === undefined ? {} : { paths: options.paths }),
        client: this.client,
        originSet: options.origins,
        serviceOrigins: options.serviceOrigins,
        signal,
      }),
      signal,
    );
    for (const document of located.documents) {
      if (signal.aborted) return;
      const origin =
        document.source.kind === 'service' ? document.source.origin : options.workspaceOrigin;
      if (origin === null) {
        if (document.source.kind === 'workspace') {
          options.log(
            'warn',
            `the OpenAPI document at ${document.source.relativePath} is not used: no verified API service is available`,
          );
        }
        continue;
      }
      const normalised = normaliseOrigin(origin);
      if (this.documents.has(normalised) || !options.origins.has(normalised)) continue;
      const where =
        document.source.kind === 'service'
          ? `${normalised}${document.source.path}`
          : document.source.relativePath;
      const parsed = await raceAbort(parseOpenApi(document.text, signal), signal);
      signal.throwIfAborted();
      if (!parsed.ok) {
        options.log('warn', `the OpenAPI document at ${where} is not used: ${parsed.message}`);
        continue;
      }
      this.documents.set(normalised, parsed.document);
      const notes = [
        parsed.document.externalRefs.length > 0
          ? `${String(parsed.document.externalRefs.length)} external $ref(s) not fetched`
          : '',
        parsed.document.serversIgnored ? 'its servers entries are ignored' : '',
      ].filter((note) => note !== '');
      options.log(
        'info',
        `OpenAPI document found at ${where} with ${String(parsed.document.operations.length)} operation(s)${notes.length === 0 ? '' : ` (${notes.join('; ')})`}`,
      );
    }
  }

  /** The mode for one origin, asking when nothing is stored; null when nothing may run. */
  private async decide(
    origin: string,
    document: ParsedOpenApi,
    approvalSignal: AbortSignal,
    runSignal: AbortSignal,
  ): Promise<OpenApiApprovalMode | null> {
    if (runSignal.aborted) return null;
    const { options } = this;
    if (options.managedOrigins.has(origin)) {
      this.statuses.set(origin, 'managed');
      return { kind: 'all' };
    }
    const stored = this.store.get(options.projectId, origin);
    if (stored !== null) {
      this.statuses.set(origin, 'stored');
      return { kind: 'approved', operations: new Set(stored.operations) };
    }
    const checklist = buildApprovalChecklist(document, origin);
    const request: OpenApiApprovalRequest = { origin, checklist };
    const eligible = eligibleOpenApiKeys(request);
    // The question is registered before the event that shows it goes out.
    const asked =
      options.approve === undefined || approvalSignal.aborted
        ? null
        : options.approve(request, approvalSignal).catch(() => null);
    options.log(
      'warn',
      `the OpenAPI operations of ${origin} need approval before any is called (${String(eligible.size)} testable GET operation(s))`,
      approvalSignal.aborted ? undefined : request,
    );
    let answer: readonly string[] | null = null;
    if (asked !== null) {
      try {
        answer = await raceAbort(asked, approvalSignal);
      } catch {
        answer = null;
      }
    }
    if (isAborted(runSignal)) return null;
    if (answer?.some((operation) => !eligible.has(operation))) {
      options.log(
        'warn',
        `the OpenAPI approval for ${origin} contains an operation outside its checklist`,
      );
      answer = null;
    }
    if (answer === null) {
      this.statuses.set(origin, 'not_answered');
      options.log(
        'info',
        `no OpenAPI operation of ${origin} was approved; none is called in this run, and the next run asks again`,
      );
      return null;
    }
    const operations = answer;
    const { approval, status } = options.db.db.transaction(
      () => {
        const current = this.store.get(options.projectId, origin);
        if (current !== null) return { approval: current, status: 'stored' as const };
        return {
          approval: this.store.set(options.projectId, origin, operations),
          status: 'answered' as const,
        };
      },
      { behavior: 'immediate' },
    );
    this.statuses.set(origin, status);
    if (status === 'answered') {
      options.log(
        'info',
        `${String(approval.operations.length)} OpenAPI operation(s) of ${origin} approved and stored`,
      );
    }
    return { kind: 'approved', operations: new Set(approval.operations) };
  }
}
