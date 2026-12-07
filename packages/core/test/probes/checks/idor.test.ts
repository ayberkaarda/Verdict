import { describe, expect, it } from 'vitest';
import { idorCheck } from '../../../src/probes/checks/idor.js';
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
  pages: [crawlPage(`${ORIGIN}/orders/1`), crawlPage(`${ORIGIN}/orders/2`)],
  loginSpec: LOGIN_SPEC,
  hasCredentials: true,
});

/** Orders 1 and 2 are alice's, 3 is bob's; `owners` controls whether pages name the owner. */
function orders(options: { readonly owners: boolean; readonly checkOwner: boolean }): FakeApp {
  const owner = (id: number): string => (id === 3 ? 'bob@example.test' : 'alice@example.test');
  return (url, sid) => {
    const match = /^\/orders\/(\d+)$/.exec(url.pathname);
    if (match === null) return html('home');
    if (sid === null) return redirectTo('/login');
    const id = Number(match[1]);
    if (id < 1 || id > 3) return html('Not found', 404, 'Not found');
    if (options.checkOwner && owner(id) !== 'alice@example.test') {
      return html('Not found', 404, 'Not found');
    }
    const detail = options.owners ? `<p>Owner: ${owner(id)}</p>` : '<p>Item: socks</p>';
    return html(detail, 200, `Order ${String(id)}`);
  };
}

describe('IDOR probe', () => {
  it('reports a deterministic finding with an ownership signal', async () => {
    const run = harness('idor', {
      surface,
      app: orders({ owners: true, checkOwner: false }),
      browser: {},
    });
    const outcome = await idorCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({
      ruleId: 'probe.idor.id-manipulation',
      target: `${ORIGIN}/orders/{id}`,
      verification: 'deterministic',
      confidence: 0.85,
    });
    // Ids the user reached (1, 2) are never treated as neighbours.
    expect(run.requests).not.toContain(`GET ${ORIGIN}/orders/2 [s1]`);
    expect(run.requests).toContain(`GET ${ORIGIN}/orders/3 [s1]`);
  });

  it('reports an unverified finding (0.6) without an ownership signal', async () => {
    const run = harness('idor', {
      surface,
      app: orders({ owners: false, checkOwner: false }),
      browser: {},
    });
    const outcome = await idorCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({ verification: 'unverified', confidence: 0.6 });
  });

  it('reports nothing when other ids answer 404', async () => {
    const run = harness('idor', {
      surface,
      app: orders({ owners: true, checkOwner: true }),
      browser: {},
    });
    expect(await idorCheck.run(run.context)).toEqual({ status: 'completed', candidates: [] });
  });

  it('skips public records (anonymous access not refused)', async () => {
    const run = harness('idor', {
      surface,
      app: (url) => html(`<p>${url.pathname}</p>`, 200, 'Order'),
      browser: {},
    });
    const outcome = await idorCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(0);
    expect(run.requests).toHaveLength(2);
  });

  it('is not run without credentials and incomplete when the login fails', async () => {
    const anonymous = harness('idor', {
      surface: surfaceOf({ pages: [crawlPage(`${ORIGIN}/orders/1`)], loginSpec: LOGIN_SPEC }),
      app: () => html('x'),
      browser: {},
    });
    expect(await idorCheck.run(anonymous.context)).toMatchObject({
      status: 'not_run',
      reason: 'no_credentials',
    });
    const failing = harness('idor', {
      surface,
      app: () => html('x'),
      browser: { loginFails: 'login_failed' },
    });
    // A login that was tried and failed leaves the probe uncovered: incomplete, not not_run.
    expect(await idorCheck.run(failing.context)).toEqual({ status: 'incomplete', candidates: [] });
    const noIds = harness('idor', {
      surface: surfaceOf({
        pages: [crawlPage(`${ORIGIN}/account`)],
        loginSpec: LOGIN_SPEC,
        hasCredentials: true,
      }),
      app: () => html('x'),
      browser: {},
    });
    expect(await idorCheck.run(noIds.context)).toMatchObject({ reason: 'no_targets' });
    expect(noIds.logins.count).toBe(0);
  });
});

describe('IDOR probe: owner-specific signal and login denial', () => {
  it('keeps a neighbour unverified when only an unrelated email differs', async () => {
    const run = harness('idor', {
      surface,
      app: (url, sid) => {
        const match = /^\/orders\/(\d+)$/.exec(url.pathname);
        if (match === null) return html('home');
        if (sid === null) return redirectTo('/login');
        const id = Number(match[1]);
        if (id < 1 || id > 3) return html('Not found', 404, 'Not found');
        // A support contact that differs per page, but no owner field.
        const contact = id === 3 ? 'help-eu@example.test' : 'help@example.test';
        return html(`<p>Item: socks</p><footer>${contact}</footer>`, 200, `Order ${String(id)}`);
      },
      browser: {},
    });
    const outcome = await idorCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({ verification: 'unverified', confidence: 0.6 });
  });

  it('reads the owner field of JSON records', async () => {
    const run = harness('idor', {
      surface: surfaceOf({
        pages: [crawlPage(`${ORIGIN}/api/orders/1`)],
        loginSpec: LOGIN_SPEC,
        hasCredentials: true,
      }),
      app: (url, sid) => {
        if (sid === null) return { status: 401, headers: { 'content-type': 'application/json' } };
        const id = Number(url.pathname.split('/').pop());
        if (id !== 1 && id !== 2) return { status: 404 };
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id,
            owner: id === 1 ? 'alice@example.test' : 'bob@example.test',
            support: 'help@example.test',
          }),
        };
      },
      browser: {},
    });
    const outcome = await idorCheck.run(run.context);
    expect(outcome.candidates[0]).toMatchObject({
      target: `${ORIGIN}/api/orders/{id}`,
      verification: 'deterministic',
    });
  });

  it('does not count a redirect elsewhere than the login as anonymous denial', async () => {
    const run = harness('idor', {
      surface,
      app: (url, sid) => {
        if (sid === null) return redirectTo('/');
        return orders({ owners: true, checkOwner: false })(url, sid);
      },
      browser: {},
    });
    expect((await idorCheck.run(run.context)).candidates).toHaveLength(0);
  });
});

describe('IDOR probe: no values of other users, no state-changing GETs', () => {
  it('stores only the structure of the neighbour record', async () => {
    const secretItem = 'Rain jacket of Bob';
    const run = harness('idor', {
      surface: surfaceOf({
        pages: [crawlPage(`${ORIGIN}/api/orders/1`)],
        loginSpec: LOGIN_SPEC,
        hasCredentials: true,
      }),
      app: (url, sid) => {
        if (sid === null) return redirectTo('/login');
        const id = Number(url.pathname.split('/').pop());
        if (id !== 1 && id !== 2) return { status: 404 };
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            id === 1
              ? { id, owner: 'alice@example.test', item: 'Socks' }
              : { id, owner: 'bob@example.test', item: secretItem },
          ),
        };
      },
      browser: {},
    });
    const outcome = await idorCheck.run(run.context);
    expect(outcome.candidates).toHaveLength(1);
    const published = JSON.stringify(outcome.candidates);
    expect(published).not.toContain('bob@example.test');
    expect(published).not.toContain(secretItem);
    const neighbour = outcome.candidates[0]?.exchanges[2];
    expect(neighbour?.bodyExcerpt).toContain('json:{id,item,owner}');
    expect(neighbour?.bodyExcerpt).toContain('"ownerField":"owner"');
  });

  it('never replays a state-changing GET on other ids', async () => {
    const run = harness('idor', {
      surface: surfaceOf({
        pages: [
          crawlPage(`${ORIGIN}/orders/12/cancel`),
          crawlPage(`${ORIGIN}/cart/remove/3`),
          crawlPage(`${ORIGIN}/items/5?action=archive`),
        ],
        loginSpec: LOGIN_SPEC,
        hasCredentials: true,
      }),
      app: () => html('ok'),
      browser: {},
    });
    expect(await idorCheck.run(run.context)).toMatchObject({
      status: 'not_run',
      reason: 'no_targets',
    });
    expect(run.requests).toEqual([]);
    expect(run.logins.count).toBe(0);
  });
});
