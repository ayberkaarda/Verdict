import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { afterEach, describe, expect, it } from 'vitest';
import { ProbeRun, type ProbeRunHost } from '../../src/orchestrator/probe-run.js';
import { acceptsConnection, pinLoopbackHost } from '../../src/orchestrator/run-helpers.js';
import { probeBrowserArgs } from '../../src/browser/pool.js';
import { createProbeClientFactory } from '../../src/probes/browser.js';
import { createProbeScope } from '../../src/probes/scope.js';
import type { ProbeRunResult, ProbeScopeInput, ProbeSurface } from '../../src/probes/types.js';
import { createRedactor } from '../../src/security/redactor.js';

// Attack: the probe scope accepted `localhost` without pinning it, so every probe hop resolved
// the name again. A local process that binds [::1]:port after the scope was frozen (the app
// listens on 127.0.0.1:port only) received the probes of the next hop whenever the resolver
// answered ::1 first, as Node does on most systems. The scope's host names are now resolved once
// when the decisions are frozen, every address must be loopback, the address that accepts the
// app's port is pinned, and every probe HTTP and browser hop connects to it for the rest of the
// phase.

interface Recorder {
  readonly server: Server;
  readonly hits: string[];
}

const servers: Server[] = [];

function listen(host: string, port: number, ipv6Only = false): Promise<Recorder> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method ?? ''} ${req.url ?? ''}`);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, ipv6Only }, () => {
      resolve({ server, hits });
    });
  });
}

async function ipv6Available(): Promise<boolean> {
  try {
    const probe = await listen('::1', 0, true);
    await new Promise<void>((resolve) => {
      probe.server.close(() => {
        resolve();
      });
    });
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

/** The resolver answer of most systems: ::1 before 127.0.0.1. */
const V6_FIRST = ['::1', '127.0.0.1'] as const;
const resolveV6First = (): Promise<readonly LookupAddress[]> =>
  Promise.resolve(V6_FIRST.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

const EMPTY_SURFACE: ProbeSurface = {
  origins: [],
  pages: [],
  forms: [],
  queryLinks: [],
  sessionLinks: [],
  routes: [],
  loginSpec: null,
  hasCredentials: false,
};

function host(input: {
  readonly origin: string;
  readonly onProbing: () => Promise<void>;
  readonly scopes: ProbeScopeInput[];
  readonly resolutions: string[];
}): ProbeRunHost {
  const port = Number(new URL(input.origin).port);
  return {
    runId: 'run-rebind',
    mode: 'deep',
    enabled: true,
    stage: () => ({
      createScope: (scope) => {
        input.scopes.push(scope);
        return createProbeScope(scope);
      },
      // The fallback resolver of unpinned names answers ::1 first, like the system resolver.
      createClients: createProbeClientFactory({ pool: null, resolveHost: resolveV6First }),
      run: async (run): Promise<ProbeRunResult> => {
        const id = run.probes?.[0] ?? 'verbose_errors';
        if (id !== 'verbose_errors') {
          return {
            status: 'completed',
            probes: [{ id, status: 'completed', candidates: [], requests: 0 }],
            requests: 0,
          };
        }
        await input.onProbing();
        const http = run.clients.forProbe(id).http;
        for (const path of ['/a', '/b', '/c']) await http.get(`${input.origin}${path}`);
        return {
          status: 'completed',
          probes: [{ id, status: 'completed', candidates: [], requests: 3 }],
          requests: 3,
        };
      },
    }),
    work: new AbortController().signal,
    preAuthorised: [],
    redactor: () => createRedactor({}),
    remainingMs: () => 60_000,
    log: () => undefined,
    report: () => [],
    pinHost: (hostname: string, ports: readonly number[]) =>
      pinLoopbackHost(
        hostname,
        (name) => {
          input.resolutions.push(name);
          return Promise.resolve(V6_FIRST);
        },
        async (address) => {
          for (const p of ports) {
            if (!(await acceptsConnection(address, p, 1_000))) return false;
          }
          expect(ports).toEqual([port]);
          return true;
        },
      ),
  };
}

describe('probes keep the loopback address their scope was frozen with', () => {
  it('a process binding [::1]:port during PROBING receives nothing', async () => {
    if (!(await ipv6Available())) return;
    const app = await listen('127.0.0.1', 0);
    const port = (app.server.address() as AddressInfo).port;
    const origin = `http://localhost:${String(port)}`;
    let decoy: Recorder | null = null;
    const scopes: ProbeScopeInput[] = [];
    const resolutions: string[] = [];
    const run = new ProbeRun(
      host({
        origin,
        scopes,
        resolutions,
        onProbing: async () => {
          // Bound after the scope was frozen, on the address `localhost` resolves to first.
          decoy = await listen('::1', port, true);
        },
      }),
    );
    run.originsFinal({
      runOrigins: [origin],
      managed: [origin],
      attached: [],
      reused: [],
      hostPins: {},
    });
    await run.prepare({ appStarted: true });
    await run.probe({
      surface: EMPTY_SURFACE,
      appStarted: true,
      phaseMs: 30_000,
      loginSpec: null,
      credentials: null,
      pool: null,
    });

    expect((decoy as Recorder | null)?.hits ?? ['decoy not started']).toEqual([]);
    expect(app.hits).toEqual(['GET /a', 'GET /b', 'GET /c']);
    // Resolved once, when the decisions were frozen; the scope carries the verified pin.
    expect(resolutions).toEqual(['localhost']);
    expect(scopes[0]?.hostPins).toEqual({ localhost: '127.0.0.1' });
    expect(run.summary().origins).toEqual([{ origin, status: 'managed' }]);
  }, 20_000);

  it('a name that resolves to a non-loopback address is not probed at all', async () => {
    const app = await listen('127.0.0.1', 0);
    const port = (app.server.address() as AddressInfo).port;
    const origin = `http://localhost:${String(port)}`;
    const scopes: ProbeScopeInput[] = [];
    const base = host({ origin, scopes, resolutions: [], onProbing: () => Promise.resolve() });
    const run = new ProbeRun({
      ...base,
      pinHost: (hostname) =>
        pinLoopbackHost(hostname, () => Promise.resolve(['127.0.0.1', '203.0.113.7'])),
    });
    run.originsFinal({
      runOrigins: [origin],
      managed: [origin],
      attached: [],
      reused: [],
      hostPins: {},
    });
    await run.prepare({ appStarted: true });
    await run.probe({
      surface: EMPTY_SURFACE,
      appStarted: true,
      phaseMs: 30_000,
      loginSpec: null,
      credentials: null,
      pool: null,
    });
    expect(app.hits).toEqual([]);
    expect(scopes).toEqual([]);
    expect(run.summary()).toMatchObject({
      status: 'not_run',
      reason: 'non_loopback',
      origins: [{ origin, status: 'non_loopback' }],
      requests: 0,
    });
  }, 20_000);

  it('the probe browser maps a pinned localhost instead of excluding it from the rules', () => {
    const [rules] = probeBrowserArgs({ localhost: '127.0.0.1' });
    expect(rules).toBe('--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND');
    expect(probeBrowserArgs({})[0]).toBe(
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
    );
  });
});
