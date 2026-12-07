import { describe, expect, it } from 'vitest';
import { authBypassCheck } from '../../src/probes/checks/auth-bypass.js';
import {
  crawlPage,
  harness,
  html,
  LOGIN_SPEC,
  ORIGIN,
  redirectTo,
  surfaceOf,
  type FakeApp,
} from '../probes/checks/fakes.js';

// Attack: a hardened app that uses one site-wide page title answers a revoked session with a
// 200 "your session has ended" page. The session-after-logout probe compared only the title, so
// it reported a deterministic high finding although the replay showed no authenticated content.

const surface = surfaceOf({
  pages: [crawlPage(`${ORIGIN}/`), crawlPage(`${ORIGIN}/account`), crawlPage(`${ORIGIN}/login`)],
  loginSpec: LOGIN_SPEC,
  hasCredentials: true,
});

function uniformTitleApp(revoked: Set<string>, stillValid: boolean): FakeApp {
  return (url, sid) => {
    if (url.pathname === '/') return html('home', 200, 'Shop');
    if (url.pathname !== '/account') return html('Not found', 404, 'Shop');
    if (sid === null) return redirectTo('/login');
    if (revoked.has(sid) && !stillValid) {
      return html(
        '<h1>Signed out</h1><p>Your session has ended. <a href="/login">Sign in again</a></p>',
        200,
        'Shop',
      );
    }
    return html('<p>Signed in as alice@example.test</p>', 200, 'Shop');
  };
}

describe('session-after-logout probe against a site-wide page title', () => {
  it('stays silent when the revoked session gets a 200 page without the user', async () => {
    const revoked = new Set<string>();
    const run = harness('auth_bypass', {
      surface,
      app: uniformTitleApp(revoked, false),
      browser: { onLogout: (id) => revoked.add(id) },
    });
    const outcome = await authBypassCheck.run(run.context);
    expect(outcome).toEqual({ status: 'completed', candidates: [] });
  });

  it('still reports a session whose authenticated page keeps naming the user', async () => {
    const revoked = new Set<string>();
    const run = harness('auth_bypass', {
      surface,
      app: uniformTitleApp(revoked, true),
      browser: { onLogout: (id) => revoked.add(id) },
    });
    const outcome = await authBypassCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({ ruleId: 'probe.auth.session-after-logout' });
  });
});
