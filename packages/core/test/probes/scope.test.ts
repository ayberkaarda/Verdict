import { describe, expect, it } from 'vitest';
import { createProbeScope } from '../../src/probes/scope.js';
import { ProbeRefusedError, type ProbeScopeInput } from '../../src/probes/types.js';

// ProbeScope (SPEC §9.7, plan §1.2): in the run's OriginSet, loopback, and managed or authorised.

const APP = 'http://127.0.0.1:3000';
const REUSED = 'http://127.0.0.1:4000';
const DECLINED = 'http://127.0.0.1:5000';
const ATTACHED = 'http://localhost:6000';
const PINNED = 'http://app.verdict.test:7000';
const REMOTE = 'http://example.com:80';

function input(overrides: Partial<ProbeScopeInput> = {}): ProbeScopeInput {
  return {
    runOrigins: [APP, REUSED, DECLINED, ATTACHED, PINNED, REMOTE],
    managedOrigins: [APP],
    authorisedOrigins: new Map([
      [REUSED, 'answered'],
      [PINNED, 'pre_authorised'],
    ]),
    refusedOrigins: new Map([[DECLINED, 'declined']]),
    hostPins: { 'app.verdict.test': '127.0.0.1' },
    ...overrides,
  };
}

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProbeRefusedError) return error.code;
    throw error;
  }
  return 'accepted';
}

describe('createProbeScope', () => {
  it('keeps only loopback origins of the run that are managed or authorised', () => {
    const scope = createProbeScope(input());
    expect(scope.origins).toEqual([APP, REUSED, PINNED]);
    expect(scope.decisions).toEqual([
      { origin: APP, status: 'managed' },
      { origin: REUSED, status: 'answered' },
      { origin: DECLINED, status: 'declined' },
      { origin: ATTACHED, status: 'not_answered' },
      { origin: PINNED, status: 'pre_authorised' },
      { origin: 'http://example.com', status: 'non_loopback' },
    ]);
    expect(scope.hostPins).toEqual({ 'app.verdict.test': '127.0.0.1' });
  });

  it('records an authorised origin outside the run and never scopes it', () => {
    const scope = createProbeScope(
      input({
        runOrigins: [APP],
        authorisedOrigins: new Map([['http://127.0.0.1:9999', 'pre_authorised']]),
      }),
    );
    expect(scope.origins).toEqual([APP]);
    expect(scope.decisions).toContainEqual({
      origin: 'http://127.0.0.1:9999',
      status: 'not_in_origin_set',
    });
  });

  it('treats an authorised name pinned to a non-loopback address as non-loopback', () => {
    const scope = createProbeScope(input({ hostPins: { 'app.verdict.test': '10.0.0.7' } }));
    expect(scope.origins).toEqual([APP, REUSED]);
    expect(scope.decisions).toContainEqual({ origin: PINNED, status: 'non_loopback' });
  });

  it('canonicalises origins (default ports, case, IPv6)', () => {
    const scope = createProbeScope(
      input({
        runOrigins: ['http://LOCALHOST:80', 'http://[::1]:8080'],
        managedOrigins: ['http://localhost', 'http://[0:0:0:0:0:0:0:1]:8080'],
        authorisedOrigins: new Map(),
        refusedOrigins: new Map(),
      }),
    );
    expect(scope.origins).toEqual(['http://localhost', 'http://[::1]:8080']);
    expect(scope.has('http://localhost:80/x')).toBe(true);
  });

  it('assertTarget refuses each case with its code before anything is sent', () => {
    const scope = createProbeScope(input());
    expect(refusal(() => scope.assertTarget(`${APP}/a?b=1`, 'GET'))).toBe('accepted');
    expect(refusal(() => scope.assertTarget(`${PINNED}/a`, 'HEAD'))).toBe('accepted');
    expect(refusal(() => scope.assertTarget('http://10.0.0.7:3000/', 'GET'))).toBe('non_loopback');
    expect(refusal(() => scope.assertTarget('http://evil.test:3000/', 'GET'))).toBe('non_loopback');
    expect(refusal(() => scope.assertTarget('http://127.0.0.1:3001/', 'GET'))).toBe(
      'not_in_origin_set',
    );
    expect(refusal(() => scope.assertTarget(`${ATTACHED}/`, 'GET'))).toBe('not_authorised');
    expect(refusal(() => scope.assertTarget(`${DECLINED}/`, 'GET'))).toBe('declined');
    expect(refusal(() => scope.assertTarget(`${REMOTE}/`, 'GET'))).toBe('non_loopback');
    expect(refusal(() => scope.assertTarget('ftp://127.0.0.1:3000/', 'GET'))).toBe('invalid_url');
    expect(refusal(() => scope.assertTarget('http://u:p@127.0.0.1:3000/', 'GET'))).toBe(
      'invalid_url',
    );
    expect(refusal(() => scope.assertTarget('/relative', 'GET'))).toBe('invalid_url');
    // A method outside the probe methods, whatever the type says.
    expect(refusal(() => scope.assertTarget(`${APP}/`, 'PUT' as 'GET'))).toBe('method_not_allowed');
    expect(refusal(() => scope.assertTarget(`${APP}/`, 'DELETE' as 'GET'))).toBe(
      'method_not_allowed',
    );
  });

  it('allows POST only to registered in-scope actions', () => {
    const scope = createProbeScope(input());
    expect(refusal(() => scope.assertTarget(`${APP}/login`, 'POST'))).toBe('post_not_allowed');
    scope.allowPost(`${APP}/login#form`);
    expect(refusal(() => scope.assertTarget(`${APP}/login`, 'POST'))).toBe('accepted');
    expect(refusal(() => scope.assertTarget(`${APP}/login?x=1`, 'POST'))).toBe('post_not_allowed');
    expect(refusal(() => scope.assertTarget(`${REUSED}/login`, 'POST'))).toBe('post_not_allowed');
    expect(
      refusal(() => {
        scope.allowPost(`${ATTACHED}/login`);
      }),
    ).toBe('not_authorised');
    expect(
      refusal(() => {
        scope.allowPost('http://127.0.0.1:3001/login');
      }),
    ).toBe('not_in_origin_set');
  });

  it('is empty when nothing is eligible', () => {
    const scope = createProbeScope(
      input({ managedOrigins: [], authorisedOrigins: new Map(), refusedOrigins: new Map() }),
    );
    expect(scope.origins).toEqual([]);
    expect(scope.has(APP)).toBe(false);
  });
});
