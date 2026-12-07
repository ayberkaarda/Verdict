import { describe, expect, it } from 'vitest';
import { verboseErrorsCheck } from '../../../src/probes/checks/verbose-errors.js';
import { crawlPage, harness, html, ORIGIN, queryLink, surfaceOf } from './fakes.js';

const STACK = `TypeError: bad id
    at parseId (file:///srv/app/server.mjs:10:5)
    at handle (file:///srv/app/server.mjs:20:9)`;

const surface = surfaceOf({
  pages: [
    crawlPage(`${ORIGIN}/`, {
      queryLinks: [queryLink(`${ORIGIN}/product?id=1`), queryLink(`${ORIGIN}/search?q=shoes`)],
    }),
  ],
});

describe('verbose errors probe', () => {
  it('reports a stack trace even in a 200 response, targeted at the origin', async () => {
    const run = harness('verbose_errors', {
      surface,
      // The crawled URL (`id=1`) is clean; only the malformed value shows the trace.
      app: (url) =>
        url.pathname === '/product' && url.searchParams.get('id') !== '1'
          ? html(`<pre>${STACK}</pre>`, 200)
          : html('ok'),
    });
    const outcome = await verboseErrorsCheck.run(run.context);
    expect(outcome.status).toBe('completed');
    expect(outcome.candidates).toHaveLength(1);
    const [candidate] = outcome.candidates;
    expect(candidate).toMatchObject({
      ruleId: 'probe.errors.stack-trace',
      target: `${ORIGIN}/`,
      severity: 'medium',
      confidence: 0.9,
      verification: 'deterministic',
    });
    expect(candidate?.observations[0]?.text).toContain('/product?id');
    // The first payload hit on /product (then its baseline); /search got both payloads.
    expect(run.requests).toHaveLength(4);
  });

  it('reports nothing without stack traces and sends two payloads per URL', async () => {
    const run = harness('verbose_errors', {
      surface,
      app: () => html('<p>Invalid product id.</p>', 400),
    });
    const outcome = await verboseErrorsCheck.run(run.context);
    expect(outcome).toEqual({ status: 'completed', candidates: [] });
    expect(run.requests).toHaveLength(4);
    expect(run.requests.some((line) => line.includes('A'.repeat(2048)))).toBe(true);
  });

  it('is not run without parameterised URLs', async () => {
    const run = harness('verbose_errors', { surface: surfaceOf({}), app: () => html('ok') });
    expect(await verboseErrorsCheck.run(run.context)).toEqual({
      status: 'not_run',
      reason: 'no_targets',
      candidates: [],
    });
    expect(run.requests).toHaveLength(0);
  });

  it('ends incomplete with what it found when its budget is spent', async () => {
    const run = harness('verbose_errors', {
      surface,
      cap: 1,
      app: () => html(`<pre>${STACK}</pre>`, 500),
    });
    const outcome = await verboseErrorsCheck.run(run.context);
    expect(outcome.status).toBe('incomplete');
    expect(outcome.status === 'incomplete' && outcome.reason).toBe('budget');
  });
});
