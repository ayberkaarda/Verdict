// Session after logout (SPEC §9.7, `probe.auth.session-after-logout`): logs in with the configured
// test account in a probe context, finds up to five protected pages (refused anonymously, served
// logged in), logs out through the app's own logout link or form, then replays the cookie snapshot
// taken at login with GET. A protected page still served with authenticated content (not a login
// page, naming the user or shaped like the logged-in page) means logout did not end the session
// on the server. When the logged-in page names the user, the replay must name them too: a
// site-wide title alone would make a "your session has ended" page look authenticated. Target:
// the logout action (`origin + pathname`).

import { probeCandidate } from '../limits.js';
import type { ProbeCheck, ProbeExchange, ProbeResponse } from '../types.js';
import {
  ensureBudget,
  guarded,
  loginNotDone,
  isStateChanging,
  notRun,
  refusesAnonymous,
  servesContent,
  shapeOf,
  transportFailures,
  tryGet,
} from './shared.js';

/** Protected pages replayed at most. */
export const AUTH_BYPASS_MAX_PAGES = 5;
/** Pages tested for protection at most. */
export const AUTH_BYPASS_MAX_CANDIDATES = 8;

const SESSION_PATH = /log-?out|sign-?out|log-?off|sign-?in|log-?in|session/i;

interface Protected {
  readonly url: URL;
  readonly anonymous: ProbeResponse;
  readonly shape: string;
  /** The logged-in page names the user. */
  readonly named: boolean;
}

export const authBypassCheck: ProbeCheck<'auth_bypass'> = {
  id: 'auth_bypass',
  run: (context) =>
    guarded(context, async (found) => {
      const { surface, browser } = context;
      if (surface.loginSpec === null) return notRun('no_login_page');
      if (!surface.hasCredentials || browser === null) return notRun('no_credentials');
      const actions = browser.logoutActions();
      if (actions.length === 0) return notRun('no_logout');

      // Pages that may need a login: authenticated crawl pages first, then routes.
      const urls = new Map<string, URL>();
      const add = (url: URL | null): void => {
        if (
          url === null ||
          !context.scope.has(url) ||
          SESSION_PATH.test(url.pathname) ||
          isStateChanging(url)
        ) {
          return;
        }
        url.hash = '';
        if (!urls.has(url.href)) urls.set(url.href, url);
      };
      const pages = [...surface.pages].sort(
        (a, b) => Number(b.authenticated) - Number(a.authenticated),
      );
      for (const page of pages) add(URL.parse(page.url));
      for (const origin of surface.origins) {
        for (const route of surface.routes) add(URL.parse(route, origin));
      }
      if (urls.size === 0) return notRun('no_targets');

      ensureBudget(context);
      const login = await browser.login();
      if (!login.ok) return loginNotDone(context, login.reason);
      const { session, identity } = login;
      const action = actions.find((candidate) => candidate.origin === session.origin);
      if (action === undefined) return notRun('no_logout');

      const protectedPages: Protected[] = [];
      const onOrigin = [...urls.values()]
        .filter((url) => url.origin === session.origin)
        .slice(0, AUTH_BYPASS_MAX_CANDIDATES);
      for (const url of onOrigin) {
        if (protectedPages.length >= AUTH_BYPASS_MAX_PAGES) break;
        const anonymous = await tryGet(context, url.href);
        if (anonymous === null || !refusesAnonymous(anonymous)) continue;
        const mine = await tryGet(context, url.href, { session });
        if (mine === null || !servesContent(mine)) continue;
        protectedPages.push({
          url,
          anonymous,
          shape: shapeOf(mine),
          named: identity.mentions(mine.text()),
        });
      }
      if (protectedPages.length === 0) {
        // With failed requests the pages may be protected but were never checked: not covered.
        if (transportFailures(context) > 0) {
          context.log(
            'warn',
            context.redact('auth_bypass: requests failed before a protected page was found'),
          );
          return { status: 'incomplete', candidates: [] };
        }
        context.log('info', context.redact('auth_bypass: no protected page found'));
        return undefined;
      }

      ensureBudget(context);
      const logout = await browser.logout(session, action);
      if (!logout.ok) {
        context.log(
          'warn',
          context.redact('auth_bypass: the logout action did not complete; not covered'),
        );
        return { status: 'incomplete', candidates: [] };
      }

      for (const page of protectedPages) {
        const replay = await tryGet(context, page.url.href, { session });
        if (replay === null || !servesContent(replay)) continue;
        const text = replay.text();
        const authenticated = page.named ? identity.mentions(text) : shapeOf(replay) === page.shape;
        if (!authenticated) continue;
        const exchanges: ProbeExchange[] = [replay.exchange, page.anonymous.exchange];
        if (logout.exchange !== null) exchanges.push(logout.exchange);
        found.push(
          probeCandidate('auth_bypass', {
            origin: action.origin,
            target: action.target,
            title: 'Session stays valid after logout',
            hypothesis:
              'Logging out only clears the cookie in the browser; the server keeps the session, so a copied or stolen session cookie keeps working after the user logged out.',
            recommendation:
              'Invalidate the session on the server when the user logs out (delete or revoke it in the session store) and rotate the session id at login.',
            observations: [
              {
                text: context.redact(
                  `After logging out, GET ${page.url.pathname} with the session cookie from before logout answered status ${String(replay.status)} with authenticated content.`,
                ),
                exchanges: [0],
              },
              {
                text: context.redact(
                  `Anonymously the same page is refused (status ${String(page.anonymous.status)}).`,
                ),
                exchanges: [1],
              },
            ],
            exchanges,
          }),
        );
        break;
      }
      return undefined;
    }),
};
