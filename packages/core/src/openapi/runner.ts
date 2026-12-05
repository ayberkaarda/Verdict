import type { TestSpec } from '@verdict/shared';
import type { ActionHistoryEntry } from '../browser/spec-runner.js';
import { SafeHttpError, type SafeHttpClient } from '../network/safe-http-client.js';
import type { OriginSet } from '../network/origin-set.js';
import { operationRequestPath, type OpenApiApprovalMode } from './factory.js';
import {
  OPENAPI_MAX_RESPONSE_BYTES,
  OPENAPI_REQUEST_TIMEOUT_MS,
  OPENAPI_VALIDATION_TIMEOUT_MS,
} from './limits.js';
import {
  documentedSuccess,
  matchSuccessResponse,
  parseSchemaRef,
  responseSchema,
} from './responses.js';
import { bundleSchema } from './schema-bundle.js';
import { operationKey, type ParsedOpenApi } from './types.js';
import { validateBody } from './validator.js';

// ApiGetRunner (SPEC §9.4). Executes one `api_get` spec. Before every execution, including
// retries and kept specs of later runs, it re-checks that the spec's service origin (from its
// `schemaRef`) is in the current run's `OriginSet` and, for an attached or reused service, that
// the operation is still in the current approval; otherwise the spec is `skipped` with the
// reason and no request is sent. Only GET is ever sent, through SafeHttpClient, with the body
// read up to 1 MB. The body is validated with ajv in a bounded worker (`validator.ts`).

export type ApiGetSkipReason =
  | 'invalid_spec'
  | 'origin_not_allowed'
  | 'operation_not_approved'
  | 'document_unavailable'
  | 'operation_missing'
  | 'response_too_large'
  | 'schema_error'
  | 'validation_timeout';

export type ApiGetResultStatus = 'passed' | 'failed' | 'timeout' | 'skipped';

/** Whether the body was checked against the documented schema. */
export type ApiGetValidation = 'validated' | 'no_schema' | 'not_validated';

export interface ApiGetResult {
  readonly slug: string;
  readonly status: ApiGetResultStatus;
  /** The run was cancelled; status is `skipped`. */
  readonly cancelled: boolean;
  /** Set when the spec was skipped (not when it was cancelled). */
  readonly skipReason?: ApiGetSkipReason;
  readonly durationMs: number;
  readonly failedStepIndex: number | null;
  /** Redacted. */
  readonly errorMessage: string | null;
  readonly actionHistory: ActionHistoryEntry[];
  /** Redacted request URL, once one was sent. */
  readonly finalUrl: string | null;
  readonly httpStatus: number | null;
  /** The spec's service origin, when its `schemaRef` could be read. */
  readonly origin: string | null;
  readonly operationKey: string | null;
  readonly validation: ApiGetValidation;
  /** References inside the schema that prevented validation. */
  readonly unresolvedRefs: readonly string[];
}

export interface ApiGetRunContext {
  /** The current run's OriginSet (not the one the spec was generated in). */
  readonly originSet: OriginSet;
  /** A SafeHttpClient whose allowed origins are the current OriginSet. */
  readonly client: SafeHttpClient;
  /**
   * The approval mode of a service origin in this run: `all` for a managed launch of a trusted
   * workspace, the stored approval (`OpenApiApprovalStore.modeFor`) for attached or reused
   * services. Read at every execution.
   */
  readonly approvalFor: (origin: string) => OpenApiApprovalMode;
  /** The current document of a service origin, used for the response schema. */
  readonly documentFor: (origin: string) => ParsedOpenApi | null;
  readonly redact?: (text: string) => string;
  readonly requestTimeoutMs?: number;
  readonly validationTimeoutMs?: number;
}

interface Draft {
  status: ApiGetResultStatus;
  cancelled: boolean;
  skipReason?: ApiGetSkipReason;
  failedStepIndex: number | null;
  errorMessage: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  origin: string | null;
  operationKey: string | null;
  validation: ApiGetValidation;
  unresolvedRefs: readonly string[];
}

/** Runs one `api_get` spec against the current run's context. */
export async function runApiGetSpec(
  spec: TestSpec,
  ctx: ApiGetRunContext,
  signal: AbortSignal,
): Promise<ApiGetResult> {
  const started = Date.now();
  const redact = ctx.redact ?? ((text: string): string => text);
  const history: ActionHistoryEntry[] = [];
  const draft: Draft = {
    status: 'skipped',
    cancelled: false,
    failedStepIndex: null,
    errorMessage: null,
    finalUrl: null,
    httpStatus: null,
    origin: null,
    operationKey: null,
    validation: 'not_validated',
    unresolvedRefs: [],
  };
  const finish = (): ApiGetResult => ({
    slug: spec.slug,
    status: draft.status,
    cancelled: draft.cancelled,
    ...(draft.skipReason === undefined ? {} : { skipReason: draft.skipReason }),
    durationMs: Date.now() - started,
    failedStepIndex: draft.failedStepIndex,
    errorMessage: draft.errorMessage === null ? null : redact(draft.errorMessage),
    actionHistory: history,
    finalUrl: draft.finalUrl === null ? null : redact(draft.finalUrl),
    httpStatus: draft.httpStatus,
    origin: draft.origin,
    operationKey: draft.operationKey,
    validation: draft.validation,
    unresolvedRefs: draft.unresolvedRefs,
  });
  const skip = (reason: ApiGetSkipReason, message: string): ApiGetResult => {
    draft.status = 'skipped';
    draft.skipReason = reason;
    draft.errorMessage = message;
    return finish();
  };
  const cancel = (): ApiGetResult => {
    draft.status = 'skipped';
    draft.cancelled = true;
    return finish();
  };
  const fail = (message: string, status: ApiGetResultStatus = 'failed'): ApiGetResult => {
    draft.status = status;
    draft.failedStepIndex = 0;
    draft.errorMessage = message;
    return finish();
  };

  const step = spec.steps[0];
  if (spec.steps.length !== 1 || step?.action !== 'api_get' || step.schemaRef === undefined) {
    return skip('invalid_spec', 'Not an api_get spec produced by the OpenAPI factory');
  }
  const ref = parseSchemaRef(step.schemaRef);
  if (ref === null || !/^2(?:[0-9]{2}|XX)$/i.test(ref.code)) {
    return skip('invalid_spec', 'The spec has no valid success response binding');
  }
  draft.origin = ref.origin;
  draft.operationKey = operationKey('get', ref.path);
  if (signal.aborted) return cancel();

  // Guards, re-evaluated at every execution.
  if (!ctx.originSet.has(ref.origin)) {
    return skip('origin_not_allowed', `Origin ${ref.origin} is not in this run's OriginSet`);
  }
  const approval = ctx.approvalFor(ref.origin);
  if (approval.kind === 'approved' && !approval.operations.has(draft.operationKey)) {
    return skip(
      'operation_not_approved',
      `${draft.operationKey} is not in the approved operation set`,
    );
  }
  const document = ctx.documentFor(ref.origin);
  if (document === null) {
    return skip('document_unavailable', `No OpenAPI document is available for ${ref.origin}`);
  }
  const operation = document.operations.find(
    (item) => item.method === 'get' && item.path === ref.path,
  );
  if (operation === undefined || documentedSuccess(operation) === null) {
    return skip('operation_missing', `${draft.operationKey} is no longer documented`);
  }
  const filled = operationRequestPath(operation);
  if (!filled.ok || filled.path !== step.path) {
    return skip(
      'invalid_spec',
      'The request path does not match the current OpenAPI operation and examples',
    );
  }
  const resolved = ctx.originSet.resolveAppPath(filled.path, ref.origin);
  if (!resolved.ok) {
    return resolved.reason === 'origin_not_allowed'
      ? skip('origin_not_allowed', resolved.message)
      : skip('invalid_spec', resolved.message);
  }

  const target = `${resolved.url.pathname}${resolved.url.search}`;
  const before = Date.now();
  history.push({
    t: before,
    phase: 'before',
    stepIndex: 0,
    action: 'api_get',
    target: redact(target),
    ok: null,
    durationMs: null,
  });
  const record = (ok: boolean): void => {
    const now = Date.now();
    history.push({
      t: now,
      phase: 'after',
      stepIndex: 0,
      action: 'api_get',
      target: redact(target),
      ok,
      durationMs: now - before,
    });
  };

  let response: ReturnType<typeof matchSuccessResponse>;
  let body: string;
  try {
    const timeoutMs = ctx.requestTimeoutMs ?? OPENAPI_REQUEST_TIMEOUT_MS;
    const answer = await ctx.client.stream({
      url: resolved.url,
      method: 'GET',
      headers: { accept: 'application/json' },
      maxResponseBytes: OPENAPI_MAX_RESPONSE_BYTES,
      deadlineMs: timeoutMs,
      idleTimeoutMs: timeoutMs,
      signal,
    });
    draft.finalUrl = answer.url;
    draft.httpStatus = answer.status;
    response = matchSuccessResponse(operation, answer.status);
    if (response === undefined) {
      answer.cancel();
      record(false);
      const codes = Object.keys(operation.responses).filter((code) =>
        /^2(?:[0-9]{2}|XX)$/i.test(code),
      );
      return fail(`Expected HTTP ${codes.join(' or ')}, got ${String(answer.status)}`);
    }
    body = await answer.text(OPENAPI_MAX_RESPONSE_BYTES + 1);
  } catch (error) {
    record(false);
    if (error instanceof SafeHttpError) {
      switch (error.code) {
        case 'aborted':
          return cancel();
        case 'timeout':
          return fail('The request timed out', 'timeout');
        case 'response_too_large':
          return skip(
            'response_too_large',
            `The response body is larger than ${String(OPENAPI_MAX_RESPONSE_BYTES)} bytes`,
          );
        default:
          return fail(`Request failed (${error.code}): ${error.message}`);
      }
    }
    return fail(`Request failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const documented = responseSchema(document, response);
  if (!documented.ok) {
    record(false);
    return skip('schema_error', `Response schema not validated: ${documented.message}`);
  }
  if (documented.schema === null) {
    record(true);
    draft.status = 'passed';
    draft.validation = 'no_schema';
    return finish();
  }
  const schema = bundleSchema(document.root, documented.schema, document.flavor);
  if (!schema.ok) {
    record(false);
    draft.unresolvedRefs = schema.unresolved ?? [];
    return skip('schema_error', `Response schema not usable: ${schema.message}`);
  }

  const verdict = await validateBody(schema.schema, body, {
    timeoutMs: ctx.validationTimeoutMs ?? OPENAPI_VALIDATION_TIMEOUT_MS,
    signal,
  });
  switch (verdict.kind) {
    case 'valid':
      record(true);
      draft.status = 'passed';
      draft.validation = 'validated';
      return finish();
    case 'invalid':
      record(false);
      draft.validation = 'validated';
      return fail(
        `Response body does not match the documented schema at ${verdict.instancePath === '' ? '/' : verdict.instancePath}: ${verdict.message}`,
      );
    case 'invalid_json':
      record(false);
      draft.validation = 'validated';
      return fail('Response body is not valid JSON');
    case 'schema_error':
      record(true);
      return skip('schema_error', `Response schema could not be compiled: ${verdict.message}`);
    case 'timeout':
      record(true);
      return skip('validation_timeout', 'Schema validation exceeded its time budget');
    case 'aborted':
      return cancel();
  }
}
