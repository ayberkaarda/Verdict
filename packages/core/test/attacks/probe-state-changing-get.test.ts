import { describe, expect, it } from 'vitest';
import { authBypassCheck } from '../../src/probes/checks/auth-bypass.js';
import { idorCheck } from '../../src/probes/checks/idor.js';
import { openRedirectCheck } from '../../src/probes/checks/open-redirect.js';
import { isStateChanging } from '../../src/probes/checks/shared.js';
import {
  crawlPage,
  harness,
  html,
  LOGIN_SPEC,
  ORIGIN,
  queryLink,
  redirectTo,
  surfaceOf,
  type FakeApp,
} from '../probes/checks/fakes.js';

// Attack: the logged-in pages link actions as GETs whose verbs are not in the action-word list
// (`/orders/1/buy`, `/orders/1/rm`). The IDOR probe replayed them on the user's own id and then
// on neighbouring ids with the logged-in session (`GET /orders/2/rm`), and the logout probe
// replayed them too. A segment after a record id names a sub-resource or an action the probes
// cannot tell apart, so such URLs are never replayed or mutated.

const ACTIONS = ['buy', 'rm', 'del', 'erase', 'claim', 'redeem', 'undo', 'restore'];

const app: FakeApp = (url, sid) => {
  if (url.pathname === '/') return html('home', 200, 'Shop');
  if (sid === null) return redirectTo('/login');
  return html(
    '<p>Signed in as alice@example.test</p><p>Owner: alice@example.test</p>',
    200,
    'Shop',
  );
};

const actionPages = ACTIONS.map((verb) => crawlPage(`${ORIGIN}/orders/1/${verb}`));

describe('probes never replay GETs that may change state', () => {
  it('treats a segment after a record id as a possible action', () => {
    for (const verb of ACTIONS) {
      expect(isStateChanging(new URL(`${ORIGIN}/orders/1/${verb}`)), verb).toBe(true);
      expect(
        isStateChanging(new URL(`${ORIGIN}/orders/6f1c2a90-4d3b-4e1f-9a7c-2b8d5e6f7a10/${verb}`)),
      ).toBe(true);
    }
    expect(isStateChanging(new URL(`${ORIGIN}/orders/1`))).toBe(false);
    expect(isStateChanging(new URL(`${ORIGIN}/orders/1/`))).toBe(false);
    expect(isStateChanging(new URL(`${ORIGIN}/api/v2/orders/12`))).toBe(false);
  });

  it('the IDOR probe neither replays nor mutates them', async () => {
    const run = harness('idor', {
      surface: surfaceOf({ pages: actionPages, loginSpec: LOGIN_SPEC, hasCredentials: true }),
      app,
      browser: {},
    });
    await idorCheck.run(run.context);
    expect(
      run.requests.filter((line) => ACTIONS.some((verb) => line.includes(`/${verb}`))),
    ).toEqual([]);
  });

  it('the logout probe does not replay them as protected pages', async () => {
    const run = harness('auth_bypass', {
      surface: surfaceOf({
        pages: [...actionPages, crawlPage(`${ORIGIN}/login`)],
        loginSpec: LOGIN_SPEC,
        hasCredentials: true,
      }),
      app,
      browser: {},
    });
    await authBypassCheck.run(run.context);
    expect(
      run.requests.filter((line) => ACTIONS.some((verb) => line.includes(`/${verb}`))),
    ).toEqual([]);
  });

  it('the parameter probes do not send them', async () => {
    const run = harness('open_redirect', {
      surface: surfaceOf({
        pages: [
          crawlPage(`${ORIGIN}/`, {
            queryLinks: ACTIONS.map((verb) => queryLink(`${ORIGIN}/orders/1/${verb}?next=/orders`)),
          }),
        ],
      }),
      app,
    });
    await openRedirectCheck.run(run.context);
    expect(
      run.requests.filter((line) => ACTIONS.some((verb) => line.includes(`/${verb}`))),
    ).toEqual([]);
  });
});
