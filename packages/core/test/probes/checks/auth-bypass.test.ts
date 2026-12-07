import { describe, expect, it } from 'vitest';
import { authBypassCheck } from '../../../src/probes/checks/auth-bypass.js';
import {
  crawlPage,
  harness,
  html,
  LOGIN_SPEC,
  ORIGIN,
  redirectTo,
  surfaceOf,
  type FakeApp,
} from './fakes.js';

const surface = surfaceOf({
  pages: [crawlPage(`${ORIGIN}/`), crawlPage(`${ORIGIN}/account`), crawlPage(`${ORIGIN}/login`)],
  loginSpec: LOGIN_SPEC,
  hasCredentials: true,
});

function app(revoked: Set<string>): FakeApp {
  return (url, sid) => {
    if (url.pathname === '/') return html('home', 200, 'Home');
    if (url.pathname !== '/account') return html('Not found', 404);
    if (sid === null || revoked.has(sid)) return redirectTo('/login');
    return html('<p>Signed in as alice@example.test</p>', 200, 'Your account');
  };
}

describe('session after logout probe', () => {
  it('reports a session that still works after logout', async () => {
    const run = harness('auth_bypass', { surface, app: app(new Set()), browser: {} });
    const outcome = await authBypassCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({
      ruleId: 'probe.auth.session-after-logout',
      target: `${ORIGIN}/logout`,
      severity: 'high',
      confidence: 0.9,
    });
    // The login page is never a protected-page candidate.
    expect(run.requests.some((line) => line.includes('/login'))).toBe(false);
  });

  it('is silent when the old session is redirected to the login after logout', async () => {
    const revoked = new Set<string>();
    const run = harness('auth_bypass', {
      surface,
      app: app(revoked),
      browser: { onLogout: (id) => revoked.add(id) },
    });
    expect(await authBypassCheck.run(run.context)).toEqual({
      status: 'completed',
      candidates: [],
    });
  });

  it('is not run without a logout action, credentials or login page', async () => {
    const noLogout = harness('auth_bypass', {
      surface,
      app: app(new Set()),
      browser: { logoutActions: 0 },
    });
    expect(await authBypassCheck.run(noLogout.context)).toMatchObject({ reason: 'no_logout' });
    expect(noLogout.logins.count).toBe(0);
    const noBrowser = harness('auth_bypass', { surface, app: app(new Set()), browser: null });
    expect(await authBypassCheck.run(noBrowser.context)).toMatchObject({
      reason: 'no_credentials',
    });
    const noSpec = harness('auth_bypass', {
      surface: surfaceOf({ pages: [crawlPage(`${ORIGIN}/account`)] }),
      app: app(new Set()),
      browser: {},
    });
    expect(await authBypassCheck.run(noSpec.context)).toMatchObject({ reason: 'no_login_page' });
  });
});
