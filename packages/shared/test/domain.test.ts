import { describe, expect, it } from 'vitest';
import {
  AuditNotRunReasonValues,
  FindingCategorySchema,
  FindingSchema,
  FindingSummarySchema,
  FindingVerificationValues,
  RunSummarySchema,
  PatchStatusSchema,
  PatchStatusValues,
  ProbeIdValues,
  ProbeNotRunReasonValues,
  ProbeOriginStatusValues,
  RunEventSchema,
  RunOptionsSchema,
  RunPhaseSchema,
  RunPhaseValues,
  RunSchema,
  SpecOriginSchema,
  SpecStatusSchema,
  TestResultStatusSchema,
  type Finding,
} from '@verdict/shared';

const baseFinding: Finding = {
  id: 'f1',
  runId: 'r1',
  resultId: 'res1',
  pageId: null,
  source: 'runner',
  severity: 'low',
  confidence: 1,
  category: 'flaky',
  title: 'Flaky test',
  observations: [],
  hypothesis: '',
  recommendation: '',
  reproductionSteps: [],
  patchDiff: null,
  patchStatus: 'none',
  files: [],
  critic: null,
  groupKey: 'flaky:login',
  ruleId: null,
  target: null,
};

describe('domain enums', () => {
  it('keeps provenance and lifecycle separate', () => {
    expect(SpecOriginSchema.options).toEqual(['smoke', 'openapi', 'llm', 'adaptive']);
    expect(SpecStatusSchema.options).toEqual(['active', 'kept', 'retired']);
    expect(SpecStatusSchema.safeParse('llm').success).toBe(false);
  });

  it('exposes the value tuples the drizzle schema uses', () => {
    expect(PatchStatusSchema.options).toEqual([...PatchStatusValues]);
    expect(TestResultStatusSchema.options).toContain('timeout');
  });

  it('adds the scanner enums', () => {
    expect(FindingCategorySchema.parse('security')).toBe('security');
    expect([...FindingVerificationValues]).toEqual([
      'deterministic',
      'llm_confirmed',
      'llm_rejected',
      'unverified',
    ]);
    expect(AuditNotRunReasonValues).toContain('registry_changed');
    expect(AuditNotRunReasonValues).toContain('quick_mode');
  });

  it('adds the probe enums and the probing phase after scanning', () => {
    expect(RunPhaseValues.indexOf('probing')).toBe(RunPhaseValues.indexOf('scanning') + 1);
    expect(RunPhaseValues.indexOf('reporting')).toBe(RunPhaseValues.indexOf('probing') + 1);
    expect([...ProbeIdValues]).toEqual([
      'verbose_errors',
      'reflected_xss',
      'open_redirect',
      'idor',
      'auth_bypass',
      'rate_limit',
    ]);
    expect(ProbeNotRunReasonValues).toContain('not_authorised');
    expect(ProbeNotRunReasonValues).toContain('no_logout');
    expect(ProbeOriginStatusValues).toContain('not_in_origin_set');
  });

  it('covers every RunOrchestrator state', () => {
    for (const phase of ['starting_app', 'adapting', 'done', 'cancelled', 'failed']) {
      expect(RunPhaseSchema.parse(phase)).toBe(phase);
    }
  });
});

describe('domain entities', () => {
  it('accepts a runner finding owned by a result', () => {
    expect(FindingSchema.parse(baseFinding)).toEqual(baseFinding);
  });

  it('requires rule id and target for scanner and probe findings', () => {
    const scanner = { ...baseFinding, source: 'scanner', resultId: null, category: 'config' };
    expect(FindingSchema.safeParse(scanner).success).toBe(false);
    expect(
      FindingSchema.safeParse({ ...scanner, ruleId: 'hardcoded-secret', target: 'src/app.ts' })
        .success,
    ).toBe(true);
  });

  it('accepts a verified security finding and keeps verification optional', () => {
    const security = {
      ...baseFinding,
      source: 'scanner',
      resultId: null,
      category: 'security',
      ruleId: 'code.eval-non-literal',
      target: 'src/run.ts',
      verification: 'llm_confirmed',
    } as const;
    expect(FindingSchema.parse(security)).toEqual(security);
    expect(FindingSchema.parse({ ...security, verification: null })).not.toHaveProperty(
      'verification',
    );
    expect(FindingSchema.safeParse({ ...security, target: '  ' }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...security, source: 'probe', ruleId: '' }).success).toBe(
      false,
    );
    expect(
      FindingSchema.safeParse({ ...security, category: 'a11y', ruleId: ' ', target: ' ' }).success,
    ).toBe(true);
    expect(FindingSchema.safeParse({ ...security, verification: 'confirmed' }).success).toBe(false);
    expect(FindingSchema.parse(baseFinding)).not.toHaveProperty('verification');
  });

  it('carries the scanner summary on runs and run summaries', () => {
    const scanner = {
      status: 'not_run',
      reason: 'quick_mode',
      sast: { status: 'not_run', reason: 'quick_mode', filesScanned: 0, filesSkipped: 0 },
      headers: { status: 'not_run', reason: 'quick_mode' },
      verification: { confirmed: 0, rejected: 0, unverified: 0 },
      audit: { status: 'not_run', reason: 'quick_mode' },
    };
    const run = {
      id: 'r1',
      projectId: null,
      target: { kind: 'attach', url: 'http://localhost:3000' },
      origins: ['http://localhost:3000'],
      mode: 'quick',
      status: 'completed',
      phase: 'done',
      startedAt: 1,
      finishedAt: 2,
      partial: false,
      score: null,
      metrics: null,
    };
    expect(RunSchema.parse({ ...run, scanner })).toEqual({ ...run, scanner });
    expect(RunSchema.parse({ ...run, scanner: null })).toStrictEqual(run);
    expect(RunSchema.safeParse({ ...run, scanner: { status: 'not_run' } }).success).toBe(false);
    expect(RunSummarySchema.shape.scanner.safeParse(scanner).success).toBe(true);
    expect(RunSummarySchema.shape.scanner.safeParse(undefined).success).toBe(true);
    const probes = {
      status: 'not_run',
      reason: 'mode',
      origins: [{ origin: 'http://localhost:3000', status: 'not_answered' }],
      probes: [],
      requests: 0,
    };
    // Absent is the canonical form of the nested probe summary too.
    expect(RunSchema.parse({ ...run, scanner: { ...scanner, probes } })).toStrictEqual({
      ...run,
      scanner: { ...scanner, probes },
    });
    expect(RunSchema.parse({ ...run, scanner })).not.toHaveProperty('scanner.probes');
    const summary = {
      id: 'f1',
      source: 'scanner',
      severity: 'high',
      category: 'security',
      confidence: 0.7,
      title: 'eval with a non-literal argument',
      location: 'src/run.ts:3:5',
      patchStatus: 'none',
      resultId: null,
      target: 'src/run.ts',
    };
    expect(FindingSummarySchema.safeParse(summary).success).toBe(false);
    expect(FindingSummarySchema.parse({ ...summary, category: 'a11y' })).toEqual({
      ...summary,
      category: 'a11y',
    });
    expect(
      FindingSummarySchema.safeParse({ ...summary, ruleId: ' ', verification: 'unverified' })
        .success,
    ).toBe(false);
    expect(
      FindingSummarySchema.parse({
        ...summary,
        ruleId: 'code.eval-non-literal',
        verification: 'unverified',
      }),
    ).toMatchObject({ ruleId: 'code.eval-non-literal', verification: 'unverified' });
  });

  it('requires a page and no result for visual findings', () => {
    const visual = { ...baseFinding, source: 'visual', category: 'visual' };
    expect(FindingSchema.safeParse(visual).success).toBe(false);
    expect(FindingSchema.safeParse({ ...visual, resultId: null, pageId: 'p1' }).success).toBe(true);
  });

  it('rejects out-of-range confidence and unknown enum values', () => {
    expect(FindingSchema.safeParse({ ...baseFinding, confidence: 1.2 }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...baseFinding, patchStatus: 'maybe' }).success).toBe(false);
  });

  it('uses null, not undefined, for absent values', () => {
    const run = {
      id: 'r1',
      projectId: null,
      target: { kind: 'attach', url: 'http://localhost:3000' },
      origins: ['http://localhost:3000'],
      mode: 'quick',
      status: 'running',
      phase: 'crawling',
      startedAt: 1,
      finishedAt: null,
      partial: false,
      score: null,
      metrics: null,
    };
    expect(RunSchema.parse(run)).toEqual(run);
    const withoutFinishedAt: Record<string, unknown> = { ...run };
    delete withoutFinishedAt['finishedAt'];
    expect(RunSchema.safeParse(withoutFinishedAt).success).toBe(false);
  });
});

describe('probe run options and events', () => {
  const target = { kind: 'attach', url: 'http://127.0.0.1:3000' } as const;

  it('accepts at most eight pre-authorised probe origins', () => {
    const origins = Array.from({ length: 8 }, (_, i) => `http://127.0.0.1:${String(3000 + i)}`);
    expect(RunOptionsSchema.parse({ target, mode: 'deep', probeOrigins: origins })).toEqual({
      target,
      mode: 'deep',
      probeOrigins: origins,
    });
    expect(
      RunOptionsSchema.safeParse({
        target,
        mode: 'deep',
        probeOrigins: [...origins, 'http://127.0.0.1:4000'],
      }).success,
    ).toBe(false);
    expect(RunOptionsSchema.safeParse({ target, probeOrigins: [''] }).success).toBe(false);
  });

  it('carries a probe authorisation request on log events', () => {
    const probeAuthorisation = {
      origin: 'http://127.0.0.1:3000',
      kind: 'attached',
      probes: [{ id: 'idor', title: 'IDOR (id manipulation)', maxRequests: 24 }],
      methods: ['GET', 'HEAD', 'POST'],
      loginAttempts: 20,
      answerByMs: 30_000,
    };
    const event = { type: 'log', level: 'info', message: 'probe?', probeAuthorisation };
    expect(RunEventSchema.parse(event)).toEqual(event);
    expect(
      RunEventSchema.safeParse({
        ...event,
        probeAuthorisation: { ...probeAuthorisation, methods: ['DELETE'] },
      }).success,
    ).toBe(false);
  });
});
