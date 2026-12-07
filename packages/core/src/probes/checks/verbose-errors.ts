// Verbose errors (SPEC §9.7, `probe.errors.stack-trace`): sends a value that breaks naive parsing,
// then a 2 KB value, to up to six parameterised URLs and reports a stack trace in any response,
// whatever its status. A trace the unmodified URL also shows without a server error (a help page
// quoting a stack trace) was not caused by the value and is not reported. One finding per origin,
// targeted at `<origin>/`, listing the paths.

import { PROBE_LIMITS, probeCandidate } from '../limits.js';
import { ERROR_PAYLOAD, LONG_ERROR_PAYLOAD, findStackTrace } from '../markers.js';
import type { ProbeCheck, ProbeExchange, ProbeObservation } from '../types.js';
import { displayPath, guarded, notRun, paramTargets, tryGet, withParam } from './shared.js';

/** Parameterised URLs probed at most. */
export const VERBOSE_ERROR_URLS = 6;

interface Hit {
  readonly path: string;
  readonly label: string;
  readonly status: number;
  readonly exchange: ProbeExchange;
}

export const verboseErrorsCheck: ProbeCheck<'verbose_errors'> = {
  id: 'verbose_errors',
  run: (context) =>
    guarded(context, async (found) => {
      // One parameter per URL, distinct paths first.
      const byPath = new Map<string, { url: URL; param: string }>();
      for (const target of paramTargets(context.surface, (url) => context.scope.has(url))) {
        const key = target.url.origin + target.url.pathname;
        if (!byPath.has(key)) byPath.set(key, { url: target.url, param: target.param });
      }
      const targets = [...byPath.values()].slice(0, VERBOSE_ERROR_URLS);
      if (targets.length === 0) return notRun('no_targets');

      const hits = new Map<string, Hit[]>();
      for (const { url, param } of targets) {
        for (const payload of [ERROR_PAYLOAD, LONG_ERROR_PAYLOAD]) {
          const response = await tryGet(context, withParam(url, param, payload).href);
          if (response === null) continue;
          const label = findStackTrace(response.text());
          if (label === null) continue;
          // The same trace on the page as crawled (and not a server error there) is content.
          const baseline = await tryGet(context, url.href);
          if (
            baseline !== null &&
            baseline.status < 500 &&
            findStackTrace(baseline.text()) !== null
          ) {
            break;
          }
          const list = hits.get(url.origin) ?? [];
          list.push({
            path: displayPath(url),
            label,
            status: response.status,
            exchange: response.exchange,
          });
          hits.set(url.origin, list);
          break;
        }
      }

      for (const [origin, list] of hits) {
        const shown = list.slice(0, PROBE_LIMITS.maxExchangesPerFinding);
        const observations: ProbeObservation[] = shown.map((hit, index) => ({
          text: context.redact(
            `GET ${hit.path} with a malformed parameter value answered status ${String(hit.status)} with a stack trace (${hit.label}).`,
          ),
          exchanges: [index],
        }));
        if (list.length > shown.length) {
          const paths = list.slice(0, PROBE_LIMITS.maxObservationPaths).map((hit) => hit.path);
          observations.push({
            text: context.redact(
              `Stack traces on ${String(list.length)} paths: ${paths.join(', ')}.`,
            ),
            exchanges: [0],
          });
        }
        found.push(
          probeCandidate('verbose_errors', {
            origin,
            target: `${origin}/`,
            title: 'Error responses expose stack traces',
            hypothesis:
              'The app returns internal error details (stack frames, source paths) to the client when a request parameter is malformed, revealing code structure and file locations.',
            recommendation:
              'Validate request parameters and return a generic error message; log stack traces on the server only and disable debug error pages outside development.',
            observations,
            exchanges: shown.map((hit) => hit.exchange),
          }),
        );
      }
      return undefined;
    }),
};
