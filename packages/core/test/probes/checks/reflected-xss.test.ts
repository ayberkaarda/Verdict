import { describe, expect, it } from 'vitest';
import { reflectedXssCheck } from '../../../src/probes/checks/reflected-xss.js';
import { crawlPage, harness, html, json, ORIGIN, queryLink, surfaceOf } from './fakes.js';

const escape = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const surface = surfaceOf({
  pages: [
    crawlPage(`${ORIGIN}/`, {
      queryLinks: [queryLink(`${ORIGIN}/search?q=shoes&page=1`)],
      forms: [
        {
          pageUrl: `${ORIGIN}/`,
          action: `${ORIGIN}/find`,
          method: 'GET',
          inputs: [{ name: 'term', type: 'search' }],
          hasPassword: false,
        },
      ],
    }),
  ],
});

describe('reflected XSS probe', () => {
  it('reports the raw marker element in HTML once per path', async () => {
    const run = harness('reflected_xss', {
      surface,
      app: (url) => html(`<p>Results for ${url.searchParams.get('q') ?? ''}</p>`),
    });
    const outcome = await reflectedXssCheck.run(run.context);
    expect(outcome.candidates.map((candidate) => candidate.target)).toEqual([`${ORIGIN}/search`]);
    expect(outcome.candidates[0]).toMatchObject({ severity: 'high', confidence: 0.95 });
    // q reflected; page and term tried too (page skipped once /search was reported).
    expect(run.requests).toHaveLength(2);
  });

  it('does not report an escaped reflection', async () => {
    const run = harness('reflected_xss', {
      surface,
      app: (url) => html(`<p>Results for ${escape(url.searchParams.get('q') ?? '')}</p>`),
    });
    const outcome = await reflectedXssCheck.run(run.context);
    expect(outcome).toEqual({ status: 'completed', candidates: [] });
    expect(run.requests).toHaveLength(3);
  });

  it('does not report a reflection in a non-HTML response', async () => {
    const run = harness('reflected_xss', {
      surface,
      app: (url) => json({ q: url.searchParams.get('q') }),
    });
    expect((await reflectedXssCheck.run(run.context)).candidates).toHaveLength(0);
  });
});
