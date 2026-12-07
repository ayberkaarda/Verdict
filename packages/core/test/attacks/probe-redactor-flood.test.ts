import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProbeBudget } from '../../src/probes/budget.js';
import {
  createProbeHttp,
  createProbeRedactor,
  createProbeSessionVault,
} from '../../src/probes/client.js';
import { createProbeScope } from '../../src/probes/scope.js';
import { createRedactor } from '../../src/security/redactor.js';
import { startServer, type TestServer } from '../network/servers.js';

// Attack: every probe response sets ~450 fresh cookies (as many as the header limit allows). Each
// value joined the probe redactor, which rebuilt its matcher on every new value, so the cost grew
// with the square of the values seen and blocked the engine's event loop well past the PROBING
// budget and any cancel. The session cookies the probes hold must stay redacted all the same.

const COOKIES_PER_RESPONSE = 450;
const RESPONSES = 40;
const SESSION_VALUE = 'sess-91c4e2a7b3d5f8';
const EARLY_COOKIE = 'early-cookie-5d1e9a';

let app: TestServer;
let served = 0;

beforeAll(async () => {
  app = await startServer((req, res) => {
    served += 1;
    const cookies = [];
    if (served === 1) cookies.push(`early=${EARLY_COOKIE}`);
    for (let i = 0; i < COOKIES_PER_RESPONSE; i += 1) {
      cookies.push(`c${String(i)}=${randomBytes(6).toString('hex')}`);
    }
    res.setHeader('set-cookie', cookies);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<p>echo ${SESSION_VALUE} ${EARLY_COOKIE} ${req.url ?? ''}</p>`);
  });
});

afterAll(async () => {
  await app.close();
});

describe('probe redactor under a cookie flood', () => {
  it('stays fast and still masks the session and early cookie values', async () => {
    const scope = createProbeScope({
      runOrigins: [app.origin],
      managedOrigins: [app.origin],
      authorisedOrigins: new Map(),
      hostPins: {},
    });
    const budget = createProbeBudget({ timeMs: 120_000 });
    const redactor = createProbeRedactor(createRedactor({}));
    const sessions = createProbeSessionVault(redactor);
    const pool = createProbeHttp({ scope, budget, redactor, sessions });
    const started = performance.now();
    try {
      const probes = ['idor', 'auth_bypass'] as const;
      let last = '';
      for (let i = 0; i < RESPONSES; i += 1) {
        const http = pool.forProbe(probes[i % 2] ?? 'idor');
        if (i === RESPONSES - 1) {
          sessions.issue(app.origin, [
            {
              name: 'sid',
              value: SESSION_VALUE,
              domain: '127.0.0.1',
              path: '/',
              expires: -1,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
          ]);
        }
        const response = await http.get(`${app.origin}/page/${String(i)}`);
        last = response.exchange.bodyExcerpt;
      }
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(10_000);
      expect(last).not.toContain(SESSION_VALUE);
      expect(last).not.toContain(EARLY_COOKIE);
    } finally {
      budget.dispose();
      await pool.close();
    }
  }, 60_000);
});
