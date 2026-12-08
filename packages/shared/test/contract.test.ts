import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { z } from 'zod';
import {
  contract,
  defineMethod,
  dispatchRequest,
  encodeFrame,
  FindingInfoSchema,
  FrameDecoder,
  FRAME_OVERSIZE,
  FRAME_PARSE_ERROR,
  jsonRpcNotificationSchema,
  jsonRpcResponseSchema,
  JSON_RPC_ERROR_CODES,
  PROBE_LOGIN_ATTEMPTS,
  PROBE_MAX_REQUESTS,
  PROBE_REQUEST_CAPS,
  ProbeAuthorisationRequestSchema,
  ProbeSummarySchema,
  RunDetailSchema,
  RunScoreSchema,
  ScannerSummarySchema,
} from '@verdict/shared';
import type { MethodHandlers, MethodName, ParamsOf, ResultOf } from '@verdict/shared';
import { getEngineMethods } from '../scripts/gen-engine-methods.js';

const ping = contract['engine.ping'];
const pingParams = { message: 'hello' };
const pingResult = { ...pingParams, engineVersion: '0.0.0', receivedAt: 1234 };

const handlers = {
  'engine.ping': (params) => Promise.resolve({ ...pingResult, message: params.message }),
  'engine.shutdown': () => Promise.resolve({ ok: true }),
} satisfies MethodHandlers;

function request(method: string, params?: unknown) {
  return { jsonrpc: '2.0', id: 7, method, params };
}

describe('engine contract', () => {
  it('retains the inferred method name, exposure, params and result', () => {
    expectTypeOf<MethodName>().toEqualTypeOf<
      | 'engine.ping'
      | 'engine.shutdown'
      | 'engine.run.start'
      | 'engine.run.startWithProbes'
      | 'engine.run.cancel'
      | 'engine.run.llmFallback.answer'
      | 'engine.run.openapiApproval.answer'
      | 'engine.run.probeAuthorisation.answer'
      | 'engine.run.probeAuthorisation.confirm'
      | 'engine.run.probeAuthorisation.pending'
      | 'engine.openapi.approvals.list'
      | 'engine.openapi.approvals.set'
      | 'engine.openapi.approvals.clear'
      | 'engine.visual.approve'
      | 'engine.visual.images'
      | 'engine.workspace.trustStatus'
      | 'engine.workspace.trust'
      | 'engine.audit.status'
      | 'engine.audit.consent.grant'
      | 'engine.audit.consent.revoke'
      | 'engine.audit.consents.list'
      | 'engine.consentHistory.list'
      | 'engine.provisioning.status'
      | 'engine.provisioning.browser.install'
      | 'engine.provisioning.browser.cancel'
      | 'engine.providers.list'
      | 'engine.providers.save'
      | 'engine.providers.setKey'
      | 'engine.providers.removeKey'
      | 'engine.providers.models'
      | 'engine.providers.test'
      | 'engine.providers.roles.get'
      | 'engine.providers.roles.set'
      | 'engine.providers.consent.status'
      | 'engine.providers.consent.grant'
      | 'engine.providers.consent.revoke'
      | 'engine.providers.recalibrate'
      | 'engine.providers.calibration.get'
      | 'engine.auth.credentials.get'
      | 'engine.auth.credentials.set'
      | 'engine.auth.credentials.clear'
      | 'engine.runs.list'
      | 'engine.runs.get'
      | 'engine.runs.diff'
      | 'engine.runs.export'
      | 'engine.runs.share'
      | 'engine.findings.list'
      | 'engine.bundle.get'
      | 'engine.evidence.read'
      | 'engine.heals.list'
      | 'engine.heals.approve'
      | 'engine.heals.reject'
      | 'shell.pickFolder'
      | 'shell.runs.share'
      | 'shell.runs.shareFolder'
      | 'shell.probeAuthorisation.confirm'
      | 'shell.run.startWithProbes'
    >();
    expectTypeOf(ping.name).toEqualTypeOf<'engine.ping'>();
    expectTypeOf(ping.exposure).toEqualTypeOf<'renderer'>();
    expectTypeOf<z.infer<typeof ping.params>>().toEqualTypeOf<{ message: string }>();
    expectTypeOf<z.infer<typeof ping.result>>().toEqualTypeOf<typeof pingResult>();
    expectTypeOf<ParamsOf<'engine.ping'>>().toEqualTypeOf<{ message: string }>();
    expectTypeOf<ResultOf<'engine.ping'>>().toEqualTypeOf<typeof pingResult>();
    expectTypeOf<ResultOf<'engine.shutdown'>>().toEqualTypeOf<{ ok: true }>();
    expectTypeOf<ResultOf<'shell.pickFolder'>>().toEqualTypeOf<{ path: string | null }>();
    expect(Object.isFrozen(ping)).toBe(true);
  });

  it('validates ping params and enforces the 200-character limit', () => {
    expect(ping.params.safeParse({ message: 'a'.repeat(200) }).success).toBe(true);
    expect(ping.params.safeParse({ message: 'a'.repeat(201) }).success).toBe(false);
    expect(ping.params.safeParse({ message: 123 }).success).toBe(false);
    expect(ping.params.safeParse({}).success).toBe(false);
  });

  it('validates shutdown and folder-picker params', () => {
    expect(contract['engine.shutdown'].params.safeParse({}).success).toBe(true);
    expect(contract['engine.shutdown'].params.safeParse({ extra: true }).success).toBe(false);
    const folderParams = contract['shell.pickFolder'].params;
    expect(folderParams.safeParse({}).success).toBe(true);
    expect(folderParams.safeParse({ title: 'a'.repeat(120) }).success).toBe(true);
    expect(folderParams.safeParse({ title: 'a'.repeat(121) }).success).toBe(false);
  });

  it('validates the LLM fallback answer and exposes it to the renderer', () => {
    const answer = contract['engine.run.llmFallback.answer'];
    expect(answer.exposure).toBe('renderer');
    expect(answer.params.safeParse({ runId: 'r1', proceed: false }).success).toBe(true);
    expect(answer.params.safeParse({ runId: 'r1' }).success).toBe(false);
    expect(answer.params.safeParse({ runId: '', proceed: true }).success).toBe(false);
    expect(answer.params.safeParse({ runId: 'r1', proceed: true, extra: 1 }).success).toBe(false);
    expect(answer.result.safeParse({ accepted: true }).success).toBe(true);
  });

  it('requires a run id and one image kind for visual review', () => {
    const review = { runId: 'run', findingId: 'finding' };
    const approve = contract['engine.visual.approve'];
    const images = contract['engine.visual.images'];
    expect(approve.params.parse(review)).toEqual(review);
    expect(approve.params.safeParse({ findingId: review.findingId }).success).toBe(false);
    for (const kind of ['baseline', 'candidate', 'diff']) {
      expect(images.params.parse({ ...review, kind })).toEqual({ ...review, kind });
    }
    expect(images.params.safeParse(review).success).toBe(false);
    expect(images.params.safeParse({ ...review, kind: 'all' }).success).toBe(false);
    expect(images.result.parse({ found: true, image: null })).toEqual({ found: true, image: null });
  });

  it('exposes the dependency audit methods to the renderer with strict params', () => {
    const names = [
      'engine.audit.status',
      'engine.audit.consent.grant',
      'engine.audit.consent.revoke',
      'engine.audit.consents.list',
    ] as const;
    for (const name of names) expect(contract[name].exposure).toBe('renderer');

    const status = contract['engine.audit.status'];
    expect(status.params.safeParse({ path: 'C:/work/app' }).success).toBe(true);
    expect(status.params.safeParse({ path: '' }).success).toBe(false);
    expect(status.params.safeParse({ path: 'a', registryOrigin: 'https://x' }).success).toBe(false);

    const grant = contract['engine.audit.consent.grant'].params;
    const request = {
      path: '/work/app',
      canonicalPath: '/work/app',
      registryOrigin: 'https://registry.npmjs.org',
    };
    expect(grant.parse(request)).toEqual(request);
    expect(grant.safeParse({ path: '/work/app', canonicalPath: '/work/app' }).success).toBe(false);
    expect(grant.safeParse({ ...request, packageManager: 'npm' }).success).toBe(false);

    const info = {
      canonicalPath: '/work/app',
      trusted: true,
      packageManager: 'pnpm',
      lockfile: 'pnpm-lock.yaml',
      supported: true,
      registry: { origin: 'https://registry.npmjs.org', source: 'default' },
      unresolvedReason: null,
      consent: { registryOrigin: 'https://registry.npmjs.org', grantedAt: 1 },
      consented: true,
      consentText: 'Send the dependency list to https://registry.npmjs.org',
    };
    expect(status.result.parse(info)).toEqual(info);
    expect(
      status.result.safeParse({ ...info, registry: { origin: 'x', source: 'global' } }).success,
    ).toBe(false);
    expect(contract['engine.audit.consent.revoke'].result.parse({ revoked: false })).toEqual({
      revoked: false,
    });
    const consent = {
      projectPath: '/work/app',
      registryOrigin: 'https://registry.npmjs.org',
      packageManager: 'npm',
      grantedAt: 5,
    };
    expect(contract['engine.audit.consents.list'].result.parse({ consents: [consent] })).toEqual({
      consents: [consent],
    });
    expect(contract['engine.audit.consents.list'].params.safeParse({ x: 1 }).success).toBe(false);
  });

  it('validates the scanner summary and requires a reason for every part that did not run', () => {
    const summary = {
      status: 'completed',
      sast: { status: 'completed', filesScanned: 12, filesSkipped: 1 },
      headers: { status: 'completed' },
      verification: { confirmed: 1, rejected: 2, unverified: 0 },
      audit: { status: 'not_run', reason: 'no_consent' },
    };
    expect(ScannerSummarySchema.parse(summary)).toEqual(summary);
    const quick = {
      status: 'not_run',
      reason: 'quick_mode',
      sast: { status: 'not_run', reason: 'quick_mode', filesScanned: 0, filesSkipped: 0 },
      headers: { status: 'not_run', reason: 'quick_mode' },
      verification: { confirmed: 0, rejected: 0, unverified: 0 },
      audit: { status: 'not_run', reason: 'quick_mode' },
    };
    expect(ScannerSummarySchema.parse(quick)).toEqual(quick);
    expect(ScannerSummarySchema.safeParse({ ...quick, reason: undefined }).success).toBe(false);
    expect(
      ScannerSummarySchema.safeParse({ ...summary, audit: { status: 'not_run' } }).success,
    ).toBe(false);
    const capped = { ...summary.sast, status: 'incomplete', limitHit: 'bytes' };
    // A capped walk cannot sit under a completed scanner, nor under a completed SAST status.
    expect(ScannerSummarySchema.safeParse({ ...summary, sast: capped }).success).toBe(false);
    expect(
      ScannerSummarySchema.safeParse({ ...summary, status: 'incomplete', sast: capped }).success,
    ).toBe(true);
    expect(
      ScannerSummarySchema.safeParse({
        ...summary,
        status: 'incomplete',
        sast: { ...summary.sast, limitHit: 'files' },
      }).success,
    ).toBe(false);
    expect(
      ScannerSummarySchema.safeParse({
        ...summary,
        headers: { status: 'incomplete', reason: 'deadline' },
      }).success,
    ).toBe(false);
    // A skipped or failed audit leaves a completed scan completed.
    expect(
      ScannerSummarySchema.safeParse({ ...summary, audit: { status: 'failed', message: 'x' } })
        .success,
    ).toBe(true);
    expect(
      ScannerSummarySchema.safeParse({ ...summary, sast: { ...summary.sast, limitHit: 'depth' } })
        .success,
    ).toBe(false);
    expect(
      ScannerSummarySchema.safeParse({
        ...summary,
        audit: { status: 'completed', packageManager: 'npm', advisories: 3 },
      }).success,
    ).toBe(true);
  });

  it('validates the probe summary: reasons, consistency with its probes, unique entries', () => {
    const completed = {
      status: 'completed',
      origins: [
        { origin: 'http://127.0.0.1:3000', status: 'managed' },
        { origin: 'http://127.0.0.1:4000', status: 'declined' },
      ],
      probes: [
        { id: 'verbose_errors', status: 'completed', requests: 7, findings: 1 },
        { id: 'auth_bypass', status: 'not_run', reason: 'no_logout', requests: 0, findings: 0 },
      ],
      requests: 9,
    };
    expect(ProbeSummarySchema.parse(completed)).toEqual(completed);
    const notRun = {
      status: 'not_run',
      reason: 'not_authorised',
      origins: [{ origin: 'http://127.0.0.1:3000', status: 'not_answered' }],
      probes: [],
      requests: 0,
    };
    expect(ProbeSummarySchema.parse(notRun)).toEqual(notRun);
    const bad = (value: unknown): boolean => !ProbeSummarySchema.safeParse(value).success;
    // A part that did not run names its reason.
    expect(bad({ ...notRun, reason: undefined })).toBe(true);
    expect(
      bad({
        ...completed,
        probes: [{ id: 'idor', status: 'not_run', requests: 0, findings: 0 }],
      }),
    ).toBe(true);
    // An incomplete probe makes the phase incomplete; a phase that did not run sent nothing.
    const cut = { id: 'idor', status: 'incomplete', reason: 'deadline', requests: 3, findings: 0 };
    expect(bad({ ...completed, probes: [cut] })).toBe(true);
    expect(
      ProbeSummarySchema.safeParse({ ...completed, status: 'incomplete', probes: [cut] }).success,
    ).toBe(true);
    expect(bad({ ...notRun, requests: 1 })).toBe(true);
    expect(bad({ ...notRun, probes: [{ ...cut, status: 'completed' }] })).toBe(true);
    // Per-probe requests never exceed the shared total; probes and origins are listed once.
    expect(bad({ ...completed, requests: 6 })).toBe(true);
    expect(
      bad({ ...completed, probes: [completed.probes[0], completed.probes[0]], requests: 14 }),
    ).toBe(true);
    expect(bad({ ...completed, origins: [completed.origins[0], completed.origins[0]] })).toBe(true);
    expect(bad({ ...completed, origins: [{ origin: 'x', status: 'authorised' }] })).toBe(true);
  });

  it('keeps probes outside the scanner status refinement', () => {
    const scanner = {
      status: 'completed',
      sast: { status: 'completed', filesScanned: 1, filesSkipped: 0 },
      headers: { status: 'completed' },
      verification: { confirmed: 0, rejected: 0, unverified: 0 },
      audit: { status: 'not_run', reason: 'no_consent' },
    };
    const probes = {
      status: 'incomplete',
      reason: 'deadline',
      origins: [{ origin: 'http://127.0.0.1:3000', status: 'answered' }],
      probes: [{ id: 'verbose_errors', status: 'incomplete', requests: 2, findings: 0 }],
      requests: 2,
    };
    // Incomplete probes leave a completed scanner completed (the scorer marks the score partial).
    expect(ScannerSummarySchema.parse({ ...scanner, probes })).toEqual({ ...scanner, probes });
    expect(ScannerSummarySchema.parse(scanner)).toEqual(scanner);
    expect(ScannerSummarySchema.safeParse({ ...scanner, probes: null }).success).toBe(false);
    expect(
      ScannerSummarySchema.safeParse({ ...scanner, probes: { ...probes, reason: 'quick_mode' } })
        .success,
    ).toBe(false);
  });

  it('refuses impossible probe summaries: counts, caps, eligible origins, canonical origins', () => {
    const managed = { origin: 'http://localhost:3000', status: 'managed' };
    const summary = {
      status: 'completed',
      origins: [managed],
      probes: [{ id: 'verbose_errors', status: 'completed', requests: 12, findings: 1 }],
      requests: 12,
    };
    expect(ProbeSummarySchema.safeParse(summary).success).toBe(true);
    const bad = (value: unknown): boolean => !ProbeSummarySchema.safeParse(value).success;
    // A probe never exceeds its own cap, nor the run the shared cap.
    expect(
      bad({ ...summary, probes: [{ ...summary.probes[0], requests: 13 }], requests: 13 }),
    ).toBe(true);
    expect(bad({ ...summary, requests: 151 })).toBe(true);
    // A probe that did not run reports no finding (it may have spent requests on a login).
    const failedLogin = { id: 'idor', status: 'not_run', reason: 'login_failed', requests: 2 };
    expect(bad({ ...summary, probes: [{ ...failedLogin, findings: 1 }], requests: 2 })).toBe(true);
    expect(bad({ ...summary, probes: [{ ...failedLogin, findings: 0 }], requests: 2 })).toBe(false);
    // Requests or a run phase need a managed or authorised origin.
    const declined = [{ origin: 'http://localhost:3000', status: 'declined' }];
    expect(bad({ ...summary, origins: declined })).toBe(true);
    expect(bad({ ...summary, origins: [], probes: [], requests: 0 })).toBe(true);
    expect(
      bad({
        status: 'not_run',
        reason: 'not_authorised',
        origins: declined,
        probes: [],
        requests: 0,
      }),
    ).toBe(false);
    // Origins compare canonically: a default port is the same origin; a non-URL is refused.
    expect(
      bad({
        ...summary,
        origins: [managed, { origin: 'HTTP://LOCALHOST:80', status: 'declined' }],
      }),
    ).toBe(false);
    expect(
      bad({
        ...summary,
        origins: [
          { origin: 'http://localhost', status: 'managed' },
          { origin: 'http://localhost:80', status: 'declined' },
        ],
      }),
    ).toBe(true);
    expect(bad({ ...summary, origins: [managed, { origin: 'nope', status: 'declined' }] })).toBe(
      true,
    );
  });

  it('fits every probe cap in the shared request cap', () => {
    const caps = Object.values(PROBE_REQUEST_CAPS);
    expect(caps.reduce((sum, cap) => sum + cap, 0)).toBeLessThanOrEqual(PROBE_MAX_REQUESTS);
    // One navigation to the login page, then one submit per synthetic login attempt.
    expect(PROBE_REQUEST_CAPS.rate_limit).toBe(PROBE_LOGIN_ATTEMPTS + 1);
  });

  it('refuses an authorisation request that understates what the probes do', () => {
    const all = [
      { id: 'verbose_errors', title: 'Verbose errors', maxRequests: 12 },
      { id: 'idor', title: 'IDOR', maxRequests: 24 },
      { id: 'rate_limit', title: 'Login rate limit', maxRequests: 21 },
    ];
    const request = {
      origin: 'http://127.0.0.1:3000',
      kind: 'attached',
      probes: all,
      methods: ['GET', 'HEAD', 'POST'],
      loginAttempts: 20,
    };
    const ok = (value: unknown): boolean =>
      ProbeAuthorisationRequestSchema.safeParse(value).success;
    expect(ok(request)).toBe(true);
    // The rate-limit probe means POST and 20 login attempts, with its own cap.
    expect(ok({ ...request, methods: ['GET', 'HEAD'] })).toBe(false);
    expect(ok({ ...request, loginAttempts: 0 })).toBe(false);
    expect(ok({ ...request, probes: [...all.slice(0, 2), { ...all[2], maxRequests: 0 }] })).toBe(
      false,
    );
    // Without login probes there is no POST and no login attempt.
    const readOnly = { ...request, probes: [all[0]], methods: ['GET', 'HEAD'], loginAttempts: 0 };
    expect(ok(readOnly)).toBe(true);
    expect(ok({ ...readOnly, methods: ['GET', 'HEAD', 'POST'] })).toBe(false);
    expect(ok({ ...readOnly, loginAttempts: 20 })).toBe(false);
    expect(ok({ ...readOnly, methods: ['GET'] })).toBe(false);
    expect(ok({ ...readOnly, methods: ['GET', 'HEAD', 'HEAD'] })).toBe(false);
    // An empty or repeated probe list, or a non-canonical origin, is refused.
    expect(ok({ ...readOnly, probes: [] })).toBe(false);
    expect(ok({ ...readOnly, probes: [all[0], all[0]] })).toBe(false);
    expect(ok({ ...readOnly, origin: 'http://127.0.0.1:3000/' })).toBe(false);
  });

  it('validates the probe authorisation request and the answer method', () => {
    const request = {
      origin: 'http://127.0.0.1:3000',
      kind: 'reused',
      probes: [{ id: 'rate_limit', title: 'Login rate limit', maxRequests: 21 }],
      methods: ['GET', 'HEAD', 'POST'],
      loginAttempts: 20,
    };
    expect(ProbeAuthorisationRequestSchema.parse(request)).toEqual(request);
    expect(
      ProbeAuthorisationRequestSchema.parse({ ...request, answerByMs: 12_000 }).answerByMs,
    ).toBe(12_000);
    expect(ProbeAuthorisationRequestSchema.safeParse({ ...request, answerByMs: -1 }).success).toBe(
      false,
    );
    expect(ProbeAuthorisationRequestSchema.safeParse({ ...request, kind: 'managed' }).success).toBe(
      false,
    );
    const answer = contract['engine.run.probeAuthorisation.answer'];
    expect(answer.exposure).toBe('renderer');
    // The renderer can only decline; a grant goes through the shell's native confirmation.
    const params = { runId: 'r1', origin: 'http://127.0.0.1:3000', authorise: false };
    expect(answer.params.parse(params)).toEqual(params);
    expect(answer.params.safeParse({ ...params, authorise: true }).success).toBe(false);
    expect(answer.params.safeParse({ ...params, authorise: 'yes' }).success).toBe(false);
    expect(answer.params.safeParse({ ...params, extra: 1 }).success).toBe(false);
    expect(answer.result.parse({ accepted: false })).toEqual({ accepted: false });
    const confirm = contract['engine.run.probeAuthorisation.confirm'];
    expect(confirm.exposure).toBe('internal');
    const ref = { runId: 'r1', origin: params.origin };
    expect(confirm.params.parse(ref)).toEqual(ref);
    expect(confirm.params.safeParse(params).success).toBe(false);
    const pending = contract['engine.run.probeAuthorisation.pending'];
    expect(pending.exposure).toBe('internal');
    expect(pending.result.parse({ request: null })).toEqual({ request: null });
    const proxied = { ...request, kind: 'attached', upstreams: ['https://api.staging.example'] };
    expect(pending.result.parse({ request: proxied })).toEqual({ request: proxied });
    expect(
      ProbeAuthorisationRequestSchema.safeParse({ ...request, upstreams: Array(9).fill('x') })
        .success,
    ).toBe(false);
    const shellConfirm = contract['shell.probeAuthorisation.confirm'];
    expect(shellConfirm.exposure).toBe('shell-local');
    expect(shellConfirm.params.parse(ref)).toEqual(ref);
    expect(shellConfirm.result.parse({ confirmed: false, accepted: false })).toEqual({
      confirmed: false,
      accepted: false,
    });
  });

  it('takes probe grants only on the engine-only and shell-local starts', () => {
    const target = { kind: 'attach', url: 'http://127.0.0.1:3000' };
    const origin = 'http://127.0.0.1:3000';
    const start = contract['engine.run.start'];
    expect(start.exposure).toBe('renderer');
    expect(start.params.safeParse({ target, mode: 'deep', probeOrigins: [origin] }).success).toBe(
      false,
    );
    expect(
      start.params.parse({ target, mode: 'deep', probeDeclined: [origin] }).probeDeclined,
    ).toEqual([origin]);
    expect(
      start.params.safeParse({ target, mode: 'deep', probeDeclined: Array(9).fill(origin) })
        .success,
    ).toBe(false);
    const granted = contract['engine.run.startWithProbes'];
    expect(granted.exposure).toBe('internal');
    expect(
      granted.params.parse({ target, mode: 'deep', probeOrigins: [origin] }).probeOrigins,
    ).toEqual([origin]);
    expect(granted.params.safeParse({ target, mode: 'deep', probeOrigins: [] }).success).toBe(
      false,
    );
    expect(
      granted.params.safeParse({ target, mode: 'deep', probeOrigins: Array(9).fill(origin) })
        .success,
    ).toBe(false);
    const shellStart = contract['shell.run.startWithProbes'];
    expect(shellStart.exposure).toBe('shell-local');
    expect(
      shellStart.result.parse({ ok: false, code: 'not_confirmed', message: 'cancelled' }),
    ).toEqual({
      ok: false,
      code: 'not_confirmed',
      message: 'cancelled',
    });
  });

  it('reports incomplete probes in the security breakdown and reads older breakdowns', () => {
    const security = {
      completed: true,
      penalty: 0.25,
      counted: [],
      partial: true,
      unverifiedHigh: 0,
      probesIncomplete: true,
    };
    const weights = { functional: 0.5, stability: 0.2, a11y: 0.15, security: 0.15 };
    const score = {
      overall: 0.8,
      functional: 1,
      stability: 1,
      a11y: 1,
      security: 0.75,
      notes: [],
      breakdown: { baseWeights: weights, weights, security },
    };
    expect(RunScoreSchema.parse(score)).toEqual(score);
    const older: Partial<typeof security> = { ...security };
    delete older.probesIncomplete;
    expect(
      RunScoreSchema.parse({ ...score, breakdown: { ...score.breakdown, security: older } }),
    ).toEqual({ ...score, breakdown: { ...score.breakdown, security: older } });
  });

  it('carries scanner data in run details and finding lists', () => {
    const scannerSummary = {
      status: 'incomplete',
      reason: 'deadline',
      sast: { status: 'completed', filesScanned: 1, filesSkipped: 0 },
      headers: { status: 'not_run', reason: 'app_not_started' },
      verification: { confirmed: 0, rejected: 0, unverified: 1 },
      audit: { status: 'failed', message: 'audit endpoint returned an error' },
    };
    const detail = RunDetailSchema.shape;
    expect(detail.scanner.safeParse(scannerSummary).success).toBe(true);
    expect(detail.scanner.safeParse(null).success).toBe(true);
    expect(detail.scanner.safeParse(undefined).success).toBe(true);
    const verification = FindingInfoSchema.shape.verification;
    for (const value of ['deterministic', 'llm_confirmed', 'llm_rejected', 'unverified', null]) {
      expect(verification.safeParse(value).success).toBe(true);
    }
    expect(verification.safeParse('llm').success).toBe(false);
    expect(FindingInfoSchema.shape.category.safeParse('security').success).toBe(true);
  });

  it('exposes the run history methods to the renderer with path-free ids', () => {
    const history = [
      'engine.runs.list',
      'engine.runs.get',
      'engine.runs.diff',
      'engine.runs.export',
      'engine.findings.list',
      'engine.bundle.get',
      'engine.evidence.read',
      'engine.heals.list',
      'engine.heals.approve',
      'engine.heals.reject',
    ] as const;
    for (const name of history) expect(contract[name].exposure).toBe('renderer');

    const read = contract['engine.evidence.read'].params;
    expect(read.safeParse({ runId: 'run-1', evidenceId: 'e-1_a' }).success).toBe(true);
    for (const evidenceId of ['../x', '..', 'a/b', 'a\b', 'C:x', '.x', '', 'a'.repeat(129)]) {
      expect(read.safeParse({ runId: 'run-1', evidenceId }).success).toBe(false);
      expect(read.safeParse({ runId: evidenceId, evidenceId: 'e1' }).success).toBe(false);
    }
    expect(read.safeParse({ runId: 'r', evidenceId: 'e', path: '/etc' }).success).toBe(false);

    const list = contract['engine.runs.list'].params;
    expect(list.parse({})).toEqual({ limit: 50 });
    expect(list.safeParse({ limit: 101 }).success).toBe(false);
    expect(list.safeParse({ cursor: '1800000000000:run-1' }).success).toBe(true);
    expect(list.safeParse({ cursor: '1:../run' }).success).toBe(false);

    const approve = contract['engine.heals.approve'].params;
    expect(approve.safeParse({ healId: 'spec-1:result-1' }).success).toBe(true);
    expect(approve.safeParse({ healId: 'spec-1' }).success).toBe(false);
    expect(approve.safeParse({ healId: '../a:b' }).success).toBe(false);

    const evidenceResult = contract['engine.evidence.read'].result;
    expect(
      evidenceResult.safeParse({
        ok: true,
        evidenceId: 'e1',
        kind: 'screenshot',
        content: { type: 'image', mimeType: 'image/jpeg', base64: 'AA==', bytes: 1 },
      }).success,
    ).toBe(true);
    expect(
      evidenceResult.safeParse({ ok: false, code: 'not_found', message: 'gone' }).success,
    ).toBe(true);
    const stale = contract['engine.heals.approve'].result.safeParse({
      ok: false,
      code: 'stale_heal',
      message: 'moved',
    });
    expect(stale.success).toBe(true);
    expect(
      contract['engine.bundle.get'].result.safeParse({ locations: { status: 'unknown' } }).success,
    ).toBe(false);
  });

  it('generates the sorted shell manifest and excludes internal methods', () => {
    const manifest = new URL(
      '../../../apps/desktop/src-tauri/generated/engine-methods.json',
      import.meta.url,
    );
    const extraInternal = defineMethod('engine.hidden', {
      params: contract['engine.shutdown'].params,
      result: contract['engine.shutdown'].result,
      exposure: 'internal',
    });
    const methods = getEngineMethods({
      'shell.pickFolder': contract['shell.pickFolder'],
      'engine.hidden': extraInternal,
      'engine.shutdown': contract['engine.shutdown'],
      'engine.ping': ping,
    });

    expect(methods).toEqual([
      { name: 'engine.ping', exposure: 'renderer' },
      { name: 'shell.pickFolder', exposure: 'shell-local' },
    ]);
    const generated = getEngineMethods(contract);
    expect(generated).toEqual(expect.arrayContaining(methods));
    expect(generated.map(({ name }) => name)).not.toContain('engine.shutdown');
    // Probe grants stay off the renderer's allowlist; the shell sends them after its dialog.
    for (const name of [
      'engine.run.startWithProbes',
      'engine.run.probeAuthorisation.confirm',
      'engine.run.probeAuthorisation.pending',
    ]) {
      expect(generated.map((entry) => entry.name)).not.toContain(name);
    }
    // Report sharing: the renderer never names a destination; the shell picks it and forwards.
    expect(generated.map((entry) => entry.name)).not.toContain('engine.runs.share');
    expect(generated).toEqual(
      expect.arrayContaining([
        { name: 'shell.probeAuthorisation.confirm', exposure: 'shell-local' },
        { name: 'shell.run.startWithProbes', exposure: 'shell-local' },
        { name: 'shell.runs.share', exposure: 'shell-local' },
        { name: 'shell.runs.shareFolder', exposure: 'shell-local' },
      ]),
    );
    expect(readFileSync(manifest, 'utf8').replaceAll('\r\n', '\n')).toBe(
      JSON.stringify(generated, null, 2) + '\n',
    );
  });
});

describe('dispatchRequest', () => {
  it('dispatches ping and returns a valid JSON-RPC success response', async () => {
    const response = await dispatchRequest(contract, handlers, request(ping.name, pingParams));
    expect(response).toEqual({ jsonrpc: '2.0', id: 7, result: pingResult });
    expect(jsonRpcResponseSchema.safeParse(response).success).toBe(true);
  });

  it('dispatches internal engine methods', async () => {
    const response = await dispatchRequest(contract, handlers, request('engine.shutdown', {}));
    expect(response).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } });
  });

  it.each(['unknown.method', 'toString'])('rejects the unknown method %s', async (method) => {
    const response = await dispatchRequest(contract, handlers, request(method, {}));
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, message: 'Method not found' },
    });
  });

  it('rejects shell-local methods before calling a handler', async () => {
    const pickFolder = vi.fn(() => Promise.resolve({ path: null }));
    const suppliedHandlers = { ...handlers, 'shell.pickFolder': pickFolder };
    const response = await dispatchRequest(
      contract,
      suppliedHandlers,
      request('shell.pickFolder', {}),
    );
    expect(response).toMatchObject({ id: 7, error: { code: -32601 } });
    expect(pickFolder).not.toHaveBeenCalled();
  });

  it('returns an issue summary for invalid params without calling the handler', async () => {
    const handlePing = vi.fn(handlers['engine.ping']);
    const response = await dispatchRequest(
      contract,
      { 'engine.ping': handlePing },
      request(ping.name, { message: 123 }),
    );
    expect(response).toMatchObject({
      id: 7,
      error: { code: -32602, data: [{ path: ['message'] }] },
    });
    expect(handlePing).not.toHaveBeenCalled();
  });

  it('returns an internal error when the handler result fails validation', async () => {
    const badHandler = () => Promise.resolve({ ...pingResult, receivedAt: 0.5 });
    const response = await dispatchRequest(
      contract,
      { 'engine.ping': badHandler },
      request(ping.name, pingParams),
    );
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32603, message: 'Internal error' },
    });
    expect(jsonRpcResponseSchema.safeParse(response).success).toBe(true);
  });

  it('rejects invalid request ids and reports malformed JSON as a parse error', async () => {
    const invalid = { ...request(ping.name, pingParams), id: -1 };
    await expect(dispatchRequest(contract, handlers, invalid)).resolves.toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    await expect(dispatchRequest(contract, handlers, FRAME_PARSE_ERROR)).resolves.toMatchObject({
      id: null,
      error: { code: -32700 },
    });
  });
});

describe('JSON-RPC notifications', () => {
  it('requires engine.event and a params value', () => {
    const event = { jsonrpc: '2.0', method: 'engine.event', params: { ready: true } };
    expect(jsonRpcNotificationSchema.safeParse(event).success).toBe(true);
    expect(jsonRpcNotificationSchema.safeParse({ ...event, method: 'engine.ping' }).success).toBe(
      false,
    );
    expect(jsonRpcNotificationSchema.safeParse({ ...event, params: undefined }).success).toBe(
      false,
    );
    expect(jsonRpcNotificationSchema.safeParse({ ...event, id: 7 }).success).toBe(false);
  });
});

describe('NDJSON framing', () => {
  it('decodes multiple frames across chunks and preserves embedded newlines', () => {
    const decoder = new FrameDecoder();
    const first = { message: 'hello\nworld' };
    const chunk = encodeFrame(first);
    expect(decoder.push(chunk.slice(0, 5))).toEqual([]);
    expect(decoder.push(chunk.slice(5) + encodeFrame(null) + 'tru')).toEqual([first, null]);
    expect(decoder.push('e\n')).toEqual([true]);
  });

  it('reports oversize once, discards the rest of that line and decodes following frames', () => {
    const decoder = new FrameDecoder({ maxLineLength: 4 });
    expect(decoder.push('1234')).toEqual([]);
    expect(decoder.push('56')).toEqual([FRAME_OVERSIZE]);
    expect(decoder.push('7890')).toEqual([]);
    expect(decoder.push('0\nnull\n12345\ntrue\n')).toEqual([null, FRAME_OVERSIZE, true]);
  });

  it('returns a parse-error event and continues decoding', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push('{\n42\n')).toEqual([FRAME_PARSE_ERROR, 42]);
  });
});
