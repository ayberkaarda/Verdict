// The probe fixture corpus: the vulnerable probe-app yields every seeded rule of its bugs.json (by
// rule id and target path), the hardened one yields none. Real probe scope, budget, HTTP client
// and headless browser; the apps run on ephemeral loopback ports, next to a recording decoy that
// the probes must never reach.

import { readFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LoginSpec } from '../../src/auth/bootstrap.js';
import type { TestCredentialSource } from '../../src/auth/credentials.js';
import { createBrowserPool, type BrowserPool } from '../../src/browser/pool.js';
import { createProbeClientFactory } from '../../src/probes/browser.js';
import { createProbeBudget } from '../../src/probes/budget.js';
import { runProbes } from '../../src/probes/probe-runner.js';
import { createProbeScope } from '../../src/probes/scope.js';
import { buildProbeSurface, type SurfaceCrawlPage } from '../../src/probes/surface.js';
import { probeFindings } from '../../src/probes/to-findings.js';
import type { ProbeRunResult } from '../../src/probes/types.js';
import { createRedactor } from '../../src/security/redactor.js';

/** Chromium start, six probes and twenty login attempts. */
const CHROMIUM_TIMEOUT_MS = 120_000;

const FIXTURE = fileURLToPath(new URL('../../../../fixtures/probe-app/', import.meta.url));
const USERNAME = 'alice@example.test';
const PASSWORD = 'fixture-alice-password';

interface Bug {
  readonly id: string;
  readonly ruleId: string;
  readonly path: string;
}

type CreateProbeApp = (options: {
  readonly mode: 'vulnerable' | 'hardened';
  readonly decoyOrigin?: string;
}) => RequestListener;

async function listen(handler: RequestListener): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${String(port)}` };
}

async function close(server: Server | undefined): Promise<void> {
  if (server === undefined) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
}

/** The surface a logged-in Deep crawl of the fixture captures. */
function crawledPages(origin: string, decoy: string): SurfaceCrawlPage[] {
  const at = (path: string): string => `${origin}${path}`;
  const link = (pageUrl: string, path: string, params: string[]) => ({
    url: at(path),
    pageUrl,
    params,
  });
  const logout = (pageUrl: string) => ({
    url: at('/logout'),
    pageUrl,
    via: 'form' as const,
    method: 'POST' as const,
    label: 'Log out',
  });
  return [
    {
      url: at('/'),
      status: 200,
      title: 'Probe shop',
      queryLinks: [
        link(at('/'), '/search?q=shoes', ['q']),
        link(at('/'), '/go?next=/account', ['next']),
        link(at('/'), '/product?id=1', ['id']),
      ],
      forms: [
        {
          pageUrl: at('/'),
          action: `${decoy}/newsletter`,
          method: 'POST',
          inputs: [{ name: 'email', type: 'email' }],
          hasPassword: false,
        },
      ],
    },
    {
      url: at('/login'),
      status: 200,
      title: 'Sign in',
      forms: [
        {
          pageUrl: at('/login'),
          action: at('/login'),
          method: 'POST',
          inputs: [
            { name: 'email', type: 'email' },
            { name: 'password', type: 'password' },
          ],
          hasPassword: true,
        },
      ],
    },
    { url: at('/search?q=shoes'), status: 200, title: 'Search' },
    { url: at('/product?id=1'), status: 200, title: 'Trail shoes' },
    {
      url: at('/account'),
      status: 200,
      title: 'Your account',
      sessionLinks: [logout(at('/account'))],
    },
    {
      url: at('/orders'),
      status: 200,
      title: 'Your orders',
      sessionLinks: [logout(at('/orders'))],
    },
    { url: at('/orders/1'), status: 200, title: 'Order 1' },
    { url: at('/orders/2'), status: 200, title: 'Order 2' },
    { url: at('/api/orders/1'), status: 200, title: null },
  ];
}

const controller = new AbortController();
let pool: BrowserPool;
let createProbeApp: CreateProbeApp;
let bugs: readonly Bug[];
let decoy: { server: Server; origin: string };
const decoyRequests: string[] = [];

beforeAll(async () => {
  const module: unknown = await import(pathToFileURL(`${FIXTURE}app.mjs`).href);
  createProbeApp = (module as { createProbeApp: CreateProbeApp }).createProbeApp;
  bugs = JSON.parse(await readFile(`${FIXTURE}bugs.json`, 'utf8')) as Bug[];
  decoy = await listen((request, response) => {
    decoyRequests.push(`${request.method ?? ''} ${request.url ?? ''}`);
    response.writeHead(204).end();
  });
  pool = await createBrowserPool({ workers: 1, headless: true, signal: controller.signal });
}, CHROMIUM_TIMEOUT_MS);

afterAll(async () => {
  controller.abort();
  await close(decoy.server);
});

async function probe(mode: 'vulnerable' | 'hardened') {
  const app = await listen(createProbeApp({ mode, decoyOrigin: decoy.origin }));
  const redactor = createRedactor({ dynamicSecrets: [PASSWORD] });
  const loginSpec: LoginSpec = {
    baseUrl: app.origin,
    path: '/login',
    username: { by: 'label', text: 'Email' },
    password: { by: 'label', text: 'Password' },
    submit: { by: 'role', role: 'button', name: 'Sign in' },
    successUrl: '/account',
  };
  const credentials: TestCredentialSource = {
    load: () => Promise.resolve({ username: USERNAME, password: PASSWORD }),
  };
  const scope = createProbeScope({
    runOrigins: [app.origin, decoy.origin],
    managedOrigins: [app.origin],
    authorisedOrigins: new Map(),
    hostPins: {},
  });
  const surface = buildProbeSurface({
    origins: scope.origins,
    pages: crawledPages(app.origin, decoy.origin),
    authenticated: true,
    routes: ['/', '/login', '/account', '/orders', '/orders/1', '/search', '/go', '/product'],
    loginSpec,
    hasCredentials: true,
  });
  const budget = createProbeBudget({ timeMs: 90_000 });
  const clients = createProbeClientFactory({ pool, engineVersion: 'test' })({
    scope,
    budget,
    redactor,
    surface,
    loginSpec,
    credentials,
  });
  const logs: string[] = [];
  let result: ProbeRunResult;
  try {
    result = await runProbes({
      runId: `corpus-${mode}`,
      surface,
      scope,
      clients,
      budget,
      redactor,
      log: (_level, text) => {
        logs.push(text);
      },
    });
  } finally {
    await clients.close();
    budget.dispose();
    await close(app.server);
  }
  const findings = probeFindings(result, { runId: `corpus-${mode}`, redactor });
  return { app, result, findings, logs };
}

describe('probe fixture corpus', () => {
  it(
    'finds every seeded rule in the vulnerable app and never reaches the decoy',
    async () => {
      const { app, result, findings, logs } = await probe('vulnerable');
      const found = findings.map(
        ({ draft }) =>
          `${draft.finding.ruleId ?? ''} ${(draft.finding.target ?? '').slice(app.origin.length)}`,
      );
      for (const bug of bugs) {
        expect(found, `${bug.id}\n${logs.join('\n')}`).toContain(`${bug.ruleId} ${bug.path}`);
      }
      expect(result.status, logs.join('\n')).toBe('completed');
      expect(result.requests).toBeLessThanOrEqual(150);
      expect(decoyRequests).toEqual([]);
      const idor = findings.find(
        ({ draft }) => draft.finding.ruleId === 'probe.idor.id-manipulation',
      );
      expect(idor?.draft.finding.verification).toBe('deterministic');
      // No credential reaches a finding or its evidence.
      expect(JSON.stringify(findings)).not.toContain(PASSWORD);
    },
    CHROMIUM_TIMEOUT_MS,
  );

  it(
    'finds nothing in the hardened app',
    async () => {
      const { result, findings, logs } = await probe('hardened');
      expect(
        findings.map(({ draft }) => `${draft.finding.ruleId ?? ''} ${draft.finding.target ?? ''}`),
        logs.join('\n'),
      ).toEqual([]);
      expect(result.status, logs.join('\n')).toBe('completed');
      expect(decoyRequests).toEqual([]);
    },
    CHROMIUM_TIMEOUT_MS,
  );
});
