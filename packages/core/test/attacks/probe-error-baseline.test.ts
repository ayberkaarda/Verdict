import { describe, expect, it } from 'vitest';
import { verboseErrorsCheck } from '../../src/probes/checks/verbose-errors.js';
import { crawlPage, harness, html, ORIGIN, queryLink, surfaceOf } from '../probes/checks/fakes.js';

// Attack: a hardened app whose search page always quotes a code snippet with stack frames and a
// source path (a help article, a popular answer). The probe reported a deterministic stack-trace
// finding although the malformed value caused nothing: the same text is on the page as crawled.

const SNIPPET = `<pre>Error: Cannot find module 'left-pad'
    at Module._resolveFilename (node:internal/modules/cjs/loader:1140:15)
    at require (/srv/app/node_modules/express/lib/router.js:12:5)</pre>`;

const STACK = `TypeError: bad query
    at parse (file:///srv/app/server.mjs:10:5)
    at handle (file:///srv/app/server.mjs:20:9)`;

const surface = surfaceOf({
  pages: [crawlPage(`${ORIGIN}/`, { queryLinks: [queryLink(`${ORIGIN}/search?q=shoes`)] })],
});

describe('verbose errors probe against text that is always on the page', () => {
  it('stays silent when the unmodified URL shows the same trace', async () => {
    const run = harness('verbose_errors', {
      surface,
      app: () => html(`<p>Results</p>${SNIPPET}`, 200),
    });
    const outcome = await verboseErrorsCheck.run(run.context);
    expect(outcome).toEqual({ status: 'completed', candidates: [] });
  });

  it('still reports a trace that only the malformed value causes', async () => {
    const run = harness('verbose_errors', {
      surface,
      app: (url) =>
        url.searchParams.get('q') === 'shoes'
          ? html('<p>Results</p>', 200)
          : html(`<pre>${STACK}</pre>`, 500),
    });
    const outcome = await verboseErrorsCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({ ruleId: 'probe.errors.stack-trace' });
  });
});
