import { describe, expect, it } from 'vitest';
import { openRedirectCheck } from '../../../src/probes/checks/open-redirect.js';
import {
  crawlPage,
  harness,
  html,
  LOGIN_SPEC,
  ORIGIN,
  queryLink,
  redirectTo,
  surfaceOf,
} from './fakes.js';

const surface = surfaceOf({
  pages: [
    crawlPage(`${ORIGIN}/`, {
      queryLinks: [queryLink(`${ORIGIN}/go?next=/account`), queryLink(`${ORIGIN}/search?q=x`)],
    }),
  ],
  loginSpec: LOGIN_SPEC,
});

describe('open redirect probe', () => {
  it('reports a redirect to the probe host and never follows it', async () => {
    const run = harness('open_redirect', {
      surface,
      app: (url) => redirectTo(url.searchParams.get('next') ?? '/'),
    });
    const outcome = await openRedirectCheck.run(run.context);
    const targets = outcome.candidates.map((candidate) => candidate.target);
    expect(targets).toContain(`${ORIGIN}/go`);
    expect(outcome.candidates[0]).toMatchObject({
      ruleId: 'probe.redirect.open',
      confidence: 0.95,
    });
    expect(run.requests.every((line) => line.startsWith(`GET ${ORIGIN}/`))).toBe(true);
    // Only redirect-like parameters are probed (q is not).
    expect(run.requests.some((line) => line.includes('/search'))).toBe(false);
  });

  it('does not report relative redirects', async () => {
    const run = harness('open_redirect', {
      surface,
      app: (url) => {
        const next = url.searchParams.get('next') ?? '/';
        return redirectTo(next.startsWith('/') && !next.startsWith('//') ? next : '/');
      },
    });
    const outcome = await openRedirectCheck.run(run.context);
    expect(outcome).toEqual({ status: 'completed', candidates: [] });
    // Two payloads on /go and two on the login route.
    expect(run.requests).toHaveLength(4);
  });

  it('reports the scheme-relative payload', async () => {
    const run = harness('open_redirect', {
      surface: surfaceOf({
        pages: [crawlPage(`${ORIGIN}/`, { queryLinks: [queryLink(`${ORIGIN}/go?next=/`)] })],
      }),
      app: (url) => {
        const next = url.searchParams.get('next') ?? '/';
        return next.startsWith('https:') ? html('no') : redirectTo(next);
      },
    });
    const outcome = await openRedirectCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(1);
    expect(run.requests).toHaveLength(2);
  });

  it('is not run without redirect parameters or a login route', async () => {
    const run = harness('open_redirect', { surface: surfaceOf({}), app: () => html('ok') });
    expect((await openRedirectCheck.run(run.context)).status).toBe('not_run');
  });
});
