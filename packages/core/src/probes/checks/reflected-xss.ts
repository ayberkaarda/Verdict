// Reflected XSS (SPEC §9.7, `probe.xss.reflected`): puts a harmless marker (a unique word, both
// quotes and a custom element named after a fresh nonce) into one query parameter or GET-form
// field at a time and reports an HTML response that contains the marker's element unescaped. An
// escaped reflection is not reported. One finding per origin and path.

import { probeCandidate } from '../limits.js';
import { isHtmlContentType, reflectsXssMarker, xssMarker } from '../markers.js';
import type { ProbeCheck } from '../types.js';
import { guarded, notRun, paramTargets, pathTarget, tryGet, withParam } from './shared.js';

export const reflectedXssCheck: ProbeCheck<'reflected_xss'> = {
  id: 'reflected_xss',
  run: (context) =>
    guarded(context, async (found) => {
      const targets = paramTargets(context.surface, (url) => context.scope.has(url));
      if (targets.length === 0) return notRun('no_targets');
      const reported = new Set<string>();
      for (const { url, param } of targets) {
        const target = pathTarget(url);
        if (reported.has(target)) continue;
        const nonce = context.nonce();
        const response = await tryGet(context, withParam(url, param, xssMarker(nonce)).href);
        if (response === null) continue;
        if (!isHtmlContentType(response.headers['content-type'])) continue;
        if (!reflectsXssMarker(response.text(), nonce)) continue;
        reported.add(target);
        found.push(
          probeCandidate('reflected_xss', {
            origin: url.origin,
            target,
            title: 'Query parameter reflected unescaped into HTML',
            hypothesis:
              'A request parameter is written into the HTML response without output encoding, so a crafted link can inject markup and script into the page (reflected XSS).',
            recommendation:
              'HTML-encode every request value written into a page (use the template engine’s auto-escaping), and add a Content-Security-Policy that blocks inline script.',
            observations: [
              {
                text: context.redact(
                  `GET ${url.pathname} with a marker element in parameter "${param}" answered status ${String(response.status)} (HTML) containing the element unescaped.`,
                ),
                exchanges: [0],
              },
            ],
            exchanges: [response.exchange],
          }),
        );
      }
      return undefined;
    }),
};
