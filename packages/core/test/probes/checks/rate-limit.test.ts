import { describe, expect, it } from 'vitest';
import { rateLimitCheck } from '../../../src/probes/checks/rate-limit.js';
import { RATE_LIMIT_ATTEMPTS } from '../../../src/probes/limits.js';
import { harness, html, LOGIN_SPEC, ORIGIN, redirectTo, surfaceOf } from './fakes.js';

const surface = surfaceOf({ loginSpec: LOGIN_SPEC });

describe('login rate-limit probe', () => {
  it('reports a login that accepts every attempt alike', async () => {
    const run = harness('rate_limit', { surface, app: () => html('x'), browser: {} });
    const outcome = await rateLimitCheck.run(run.context);
    expect(run.attempts.count).toBe(RATE_LIMIT_ATTEMPTS);
    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({
      ruleId: 'probe.auth.no-rate-limit',
      target: `${ORIGIN}/login`,
      severity: 'medium',
      confidence: 0.8,
    });
    // The configured account is never used.
    expect(run.logins.count).toBe(0);
  });

  it('stops at the first limiting signal (429 at attempt 5) without a finding', async () => {
    const run = harness('rate_limit', {
      surface,
      app: () => html('x'),
      browser: {
        attempt: (index) =>
          index >= 5
            ? { ...html('Too many attempts', 429), headers: { 'retry-after': '60' } }
            : html('Invalid email or password.', 401),
      },
    });
    expect(await rateLimitCheck.run(run.context)).toEqual({ status: 'completed', candidates: [] });
    expect(run.attempts.count).toBe(5);
  });

  it('treats a throttling message or a retry-after header as a limit', async () => {
    for (const reply of [
      html('Account locked, try again later', 200),
      { ...html('Invalid', 401), headers: { 'retry-after': '5' } },
    ]) {
      const run = harness('rate_limit', {
        surface,
        app: () => html('x'),
        browser: { attempt: (index) => (index === 3 ? reply : html('Invalid', 401)) },
      });
      expect((await rateLimitCheck.run(run.context)).candidates).toHaveLength(0);
      expect(run.attempts.count).toBe(3);
    }
  });

  it('does not report when the last attempt is slowed down', async () => {
    const run = harness('rate_limit', {
      surface,
      app: () => html('x'),
      browser: {
        attempt: (index) => ({
          ...html('Invalid', 401),
          durationMs: index === RATE_LIMIT_ATTEMPTS ? 3_000 : 10,
        }),
      },
    });
    expect((await rateLimitCheck.run(run.context)).candidates).toHaveLength(0);
  });

  it('is not run without a login page and incomplete when the budget runs out', async () => {
    const none = harness('rate_limit', {
      surface: surfaceOf({}),
      app: () => html('x'),
      browser: {},
    });
    expect(await rateLimitCheck.run(none.context)).toMatchObject({ reason: 'no_login_page' });
    const short = harness('rate_limit', { surface, app: () => html('x'), browser: {}, cap: 7 });
    expect(await rateLimitCheck.run(short.context)).toEqual({
      status: 'incomplete',
      reason: 'budget',
      candidates: [],
    });
  });
});

describe('login rate-limit probe: inconclusive attempts', () => {
  it('does not report a login endpoint that answers 5xx; the probe is incomplete', async () => {
    const run = harness('rate_limit', {
      surface,
      app: () => html('x'),
      browser: { attempt: () => html('Internal Server Error', 500) },
    });
    expect(await rateLimitCheck.run(run.context)).toEqual({
      status: 'incomplete',
      candidates: [],
    });
    expect(run.attempts.count).toBe(1);
  });

  it('stops at the first attempt that is not a recognisable rejection', async () => {
    const run = harness('rate_limit', {
      surface,
      app: () => html('x'),
      browser: {
        attempt: (index) => (index === 4 ? html('Welcome back', 200) : html('Invalid', 401)),
      },
    });
    const outcome = await rateLimitCheck.run(run.context);
    expect(outcome).toEqual({ status: 'incomplete', candidates: [] });
    expect(run.attempts.count).toBe(4);
  });

  it('counts a rejection message or a redirect back to the login page', async () => {
    for (const reply of [html('Incorrect email or password', 200), redirectTo('/login?error=1')]) {
      const run = harness('rate_limit', {
        surface,
        app: () => html('x'),
        browser: { attempt: () => reply },
      });
      expect((await rateLimitCheck.run(run.context)).candidates).toHaveLength(1);
    }
  });

  it('treats a redirect elsewhere as inconclusive', async () => {
    const run = harness('rate_limit', {
      surface,
      app: () => html('x'),
      browser: { attempt: () => redirectTo('/dashboard') },
    });
    expect(await rateLimitCheck.run(run.context)).toEqual({
      status: 'incomplete',
      candidates: [],
    });
  });
});
