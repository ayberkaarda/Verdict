import { describe, expect, it } from 'vitest';
import { ProbeAuthorisationRequestSchema } from '@verdict/shared';
import {
  buildProbeAuthorisationRequest,
  createProbeExchange,
  createRedactor,
  idorCandidate,
  IDOR_UNVERIFIED_CONFIDENCE,
  PROBE_CAPS,
  PROBE_LIMITS,
  probeCandidate,
  redactProbeText,
  type ProbeCandidateDraft,
} from '@verdict/core';

const SECRET = 'sk-live-0123456789abcdefSECRET';
const redactor = createRedactor({ dynamicSecrets: [SECRET] });

function exchange(body = 'ok') {
  return createProbeExchange(
    {
      probe: 'idor',
      method: 'GET',
      url: `http://127.0.0.1:3000/orders/2?token=${SECRET}`,
      status: 200,
      headers: {
        'Content-Type': 'text/html',
        'set-cookie': `sid=${SECRET}`,
        authorization: `Bearer ${SECRET}`,
        location: `/next?t=${SECRET}`,
      },
      body,
      durationMs: 3,
    },
    redactor,
  );
}

function draft(overrides: Partial<ProbeCandidateDraft> = {}): ProbeCandidateDraft {
  return {
    origin: 'http://127.0.0.1:3000',
    target: 'http://127.0.0.1:3000/orders/{id}',
    title: 'Order of another user readable',
    hypothesis: 'h',
    recommendation: 'r',
    observations: [{ text: redactProbeText('neighbour order served', redactor), exchanges: [0] }],
    exchanges: [exchange()],
    ...overrides,
  };
}

describe('probe exchange boundary', () => {
  it('redacts the URL, keeps only allowlisted headers and caps the body', () => {
    const body = `${'a'.repeat(PROBE_LIMITS.evidenceBodyChars - 5)}${SECRET}${'b'.repeat(5000)}`;
    const record = exchange(body);
    const serialised = JSON.stringify(record);
    expect(serialised).not.toContain(SECRET);
    expect(Object.keys(record.headers).sort()).toEqual(['content-type', 'location']);
    expect(record.bodyExcerpt.length).toBeLessThanOrEqual(PROBE_LIMITS.evidenceBodyChars);
    expect(record.bodyTruncated).toBe(true);
    expect(Buffer.byteLength(serialised)).toBeLessThanOrEqual(PROBE_LIMITS.exchangeMaxBytes);
    expect(exchange('short').bodyTruncated).toBe(false);
  });

  it('redacts and caps published text', () => {
    const text = redactProbeText(`value ${SECRET} ${'x'.repeat(500)}`, redactor);
    expect(text).not.toContain(SECRET);
    expect(text.length).toBeLessThanOrEqual(PROBE_LIMITS.observationChars);
  });
});

describe('probe candidate constructors', () => {
  it('take rule, severity and confidence from the rule table', () => {
    const candidate = probeCandidate('reflected_xss', draft());
    expect(candidate).toMatchObject({
      ruleId: 'probe.xss.reflected',
      severity: 'high',
      verification: 'deterministic',
      confidence: 0.95,
    });
  });

  it('score an IDOR only with an ownership signal', () => {
    expect(idorCandidate(draft(), true)).toMatchObject({
      verification: 'deterministic',
      confidence: 0.85,
    });
    expect(idorCandidate(draft(), false)).toMatchObject({
      verification: 'unverified',
      confidence: IDOR_UNVERIFIED_CONFIDENCE,
    });
  });

  it('refuse candidates without valid exchange citations', () => {
    expect(() => probeCandidate('open_redirect', draft({ exchanges: [] }))).toThrow(RangeError);
    const four = [exchange(), exchange(), exchange(), exchange()];
    expect(() => probeCandidate('open_redirect', draft({ exchanges: four }))).toThrow(RangeError);
    const dangling = [{ text: redactProbeText('x', redactor), exchanges: [1] }];
    expect(() => idorCandidate(draft({ observations: dangling }), true)).toThrow(RangeError);
    expect(() => idorCandidate(draft({ observations: [] }), true)).toThrow(RangeError);
  });
});

describe('probe authorisation request', () => {
  it('derives a request the contract accepts from the enabled probes', () => {
    const all = buildProbeAuthorisationRequest({
      origin: 'http://LOCALHOST:80',
      kind: 'reused',
      answerByMs: 5000,
    });
    expect(ProbeAuthorisationRequestSchema.parse(all)).toEqual(all);
    expect(all).toMatchObject({
      origin: 'http://localhost',
      methods: ['GET', 'HEAD', 'POST'],
      loginAttempts: 20,
      answerByMs: 5000,
    });
    expect(all.probes.map((probe) => [probe.id, probe.maxRequests])).toEqual(
      Object.entries(PROBE_CAPS),
    );
    const readOnly = buildProbeAuthorisationRequest({
      origin: 'http://127.0.0.1:3000',
      kind: 'attached',
      probes: ['open_redirect', 'verbose_errors'],
    });
    expect(ProbeAuthorisationRequestSchema.parse(readOnly)).toEqual(readOnly);
    expect(readOnly).toMatchObject({ methods: ['GET', 'HEAD'], loginAttempts: 0 });
    expect(readOnly.probes.map((probe) => probe.id)).toEqual(['verbose_errors', 'open_redirect']);
    expect(() => buildProbeAuthorisationRequest({ origin: 'ftp://x', kind: 'attached' })).toThrow(
      RangeError,
    );
  });
});
