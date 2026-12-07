// Open redirect (SPEC §9.7, `probe.redirect.open`): sets redirect-like parameters (`next`,
// `redirect`, `returnTo`, ...) of links, GET forms and the login route to an absolute and a
// scheme-relative URL on the reserved host `verdict-probe.invalid`, and reports a 3xx whose
// `Location` resolves to that host. Redirects are never followed, so the host is never contacted.

import { probeCandidate } from '../limits.js';
import { isRedirectParam, redirectPayloads, redirectsToProbeHost } from '../markers.js';
import type { ProbeCheck } from '../types.js';
import {
  guarded,
  isRedirect,
  notRun,
  paramTargets,
  pathTarget,
  tryGet,
  withParam,
  type ParamTarget,
} from './shared.js';

/** Parameter tried on the login route when no link or form names one there. */
const LOGIN_ROUTE_PARAM = 'next';

export const openRedirectCheck: ProbeCheck<'open_redirect'> = {
  id: 'open_redirect',
  run: (context) =>
    guarded(context, async (found) => {
      const inScope = (url: URL): boolean => context.scope.has(url);
      const targets: ParamTarget[] = paramTargets(context.surface, inScope).filter((target) =>
        isRedirectParam(target.param),
      );
      const spec = context.surface.loginSpec;
      const login = spec === null ? null : URL.parse(spec.path, spec.baseUrl);
      if (
        login !== null &&
        inScope(login) &&
        !targets.some((target) => pathTarget(target.url) === pathTarget(login))
      ) {
        login.search = '';
        login.hash = '';
        targets.push({ url: login, param: LOGIN_ROUTE_PARAM, text: true });
      }
      if (targets.length === 0) return notRun('no_targets');

      const reported = new Set<string>();
      for (const { url, param } of targets) {
        const target = pathTarget(url);
        if (reported.has(target)) continue;
        const nonce = context.nonce();
        for (const payload of redirectPayloads(nonce)) {
          const request = withParam(url, param, payload);
          const response = await tryGet(context, request.href);
          if (response === null || !isRedirect(response.status)) continue;
          if (!redirectsToProbeHost(response.location, request.href)) continue;
          reported.add(target);
          found.push(
            probeCandidate('open_redirect', {
              origin: url.origin,
              target,
              title: 'Redirect parameter accepts other hosts',
              hypothesis:
                'The app redirects to whatever URL a request parameter names, so a link on this trusted origin can send users to an attacker’s site (open redirect, useful for phishing and token theft).',
              recommendation:
                'Redirect only to relative paths that start with a single "/" (reject "//" and "/\\"), or to an allowlist of known destinations; fall back to a fixed page otherwise.',
              observations: [
                {
                  text: context.redact(
                    `GET ${url.pathname} with parameter "${param}" set to a URL on the reserved host verdict-probe.invalid answered status ${String(response.status)} with a Location on that host (not followed).`,
                  ),
                  exchanges: [0],
                },
              ],
              exchanges: [response.exchange],
            }),
          );
          break;
        }
      }
      return undefined;
    }),
};
