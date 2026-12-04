// Cancel through the orchestrator with real processes (SPEC §3.1, §4.5): a managed service starts a
// listening descendant; cancelling the run must stop that descendant (its PID with the recorded
// start time is gone and its port is free) before `run_finished`, while a listener the run only
// reused keeps running.

import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunEvent } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { RunOrchestrator, createDefaultStages } from '../../src/orchestrator/index.js';
import { realpathNative } from '../../src/policy/index.js';
import { createProcessTable, type ProcessTable } from '../../src/process/index.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { envWithPathFirst, fixture, isListening, waitFor } from '../process/helpers.js';
import { fakeBrowser, fakePage, makeDataDir, memoryDb } from './fakes.js';

const supported = process.platform === 'win32' || process.platform === 'linux';

/** The web service: serves HTML, announces its port and starts a detached listening descendant. */
const WEB_SERVER = `import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
const [grandchild, infoFile] = process.argv.slice(2);
const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end('<!doctype html><title>web</title><main>web</main>');
});
server.listen(0, () => {
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const child = spawn(process.execPath, [grandchild, infoFile], {
    stdio: 'ignore',
    windowsHide: true,
    detached: true,
  });
  child.unref();
  console.log('  Local:   http://localhost:' + port + '/');
});
`;

let base: string;
let root: string;
let fakeBin: string;
let infoFile: string;
let db: DatabaseService;
let data: ReturnType<typeof makeDataDir>;
let table: ProcessTable;
let external: ChildProcess | undefined;

async function readInfo(): Promise<{ pid: number; port: number } | undefined> {
  try {
    const [pid, port] = (await readFile(infoFile, 'utf8')).trim().split(' ').map(Number);
    return pid !== undefined && port !== undefined && port > 0 ? { pid, port } : undefined;
  } catch {
    return undefined;
  }
}

async function startExternal(): Promise<number> {
  const child = spawn(process.execPath, [fixture('server.mjs')], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  external = child;
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => (text += chunk));
  return waitFor(
    () => {
      const match = /localhost:(\d+)/.exec(text);
      return match?.[1] === undefined ? undefined : Number(match[1]);
    },
    10_000,
    'the external server',
  );
}

beforeAll(async () => {
  if (!supported) return;
  base = await realpathNative(await mkdtemp(path.join(tmpdir(), 'verdict-cancel-')));
  root = path.join(base, 'ws');
  fakeBin = path.join(base, 'pm-bin');
  infoFile = path.join(base, 'grandchild.txt');
  await mkdir(root, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await copyFile(fixture('grandchild.mjs'), path.join(root, 'grandchild.mjs'));
  await writeFile(path.join(root, 'web.mjs'), WEB_SERVER);
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'cancel-demo',
      scripts: { dev: `node web.mjs grandchild.mjs ${JSON.stringify(infoFile)}` },
    }),
  );
  await writeFile(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
  if (process.platform === 'win32') {
    await writeFile(
      path.join(fakeBin, 'npm.cmd'),
      `@"${process.execPath}" "${fixture('fake-pm.mjs')}" %*\r\n`,
    );
  } else {
    const shim = path.join(fakeBin, 'npm');
    await writeFile(
      shim,
      `#!/bin/sh\nexec "${process.execPath}" "${fixture('fake-pm.mjs')}" "$@"\n`,
    );
    await chmod(shim, 0o755);
  }
  db = memoryDb();
  data = makeDataDir();
  table = createProcessTable();
}, 30_000);

afterAll(async () => {
  if (!supported) return;
  external?.kill();
  await table.dispose();
  db.close();
  data.cleanup();
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

describe.runIf(supported)('RunOrchestrator cancel with real processes', () => {
  it('stops the observed descendant and frees its port, and keeps a reused listener', async () => {
    const externalPort = await startExternal();
    await new WorkspaceTrustStore(db).grant(root);
    const browser = fakeBrowser({ pages: [fakePage('http://localhost:3000/')], hangCrawl: true });
    const real = createDefaultStages({
      db,
      browser: browser.stage,
      env: envWithPathFirst(fakeBin),
    });
    const stages = {
      ...real,
      discover: () =>
        Promise.resolve({
          projectName: 'cancel-demo',
          fingerprint: 'sha256:cancel-demo',
          cacheHit: false,
          launchPlan: {
            kind: 'multi' as const,
            entryService: 'web',
            services: [
              {
                name: 'web',
                cwd: '.',
                command: { pm: 'npm' as const, verb: 'run' as const, script: 'dev' },
                healthPath: '/',
                servesHtml: true,
              },
              {
                name: 'api',
                cwd: '.',
                command: { pm: 'npm' as const, verb: 'run' as const, script: 'dev' },
                expectedPort: externalPort,
                healthPath: '/',
                servesHtml: false,
              },
            ],
          },
          routes: [],
          dynamicSecrets: [],
        }),
    };
    const orchestrator = new RunOrchestrator({
      db,
      dataDir: data.dir,
      stages,
      // Reusing the unidentified external listener on the api port is approved explicitly.
      prompts: {
        confirm: {
          confirm: (request) => Promise.resolve(request.kind === 'reuse-listener'),
        },
      },
    });
    const events: RunEvent[] = [];
    const handle = await orchestrator.start(
      { target: { kind: 'managed', projectPath: root } },
      (event) => events.push(event),
    );

    const { pid, port } = await waitFor(readInfo, 30_000, 'the descendant');
    await waitFor(
      () => (events.some((event) => event.type === 'page_discovered') ? true : undefined),
      30_000,
      'the crawl',
    );
    const before = await table.get(pid);
    expect(before, 'descendant is running').toBeDefined();
    expect(await isListening(port)).toBe(true);
    // Two sampler intervals, so the tracker has observed the descendant.
    await new Promise((resolve) => setTimeout(resolve, 1_200));

    handle.cancel();
    const summary = await handle.done;
    expect(summary.status).toBe('cancelled');
    expect(summary.services.find((service) => service.name === 'api')?.status).toBe('reused');
    expect(summary.diagnosis.join(' ')).not.toMatch(/teardown did not finish/);

    const after = await table.get(pid);
    expect(after?.startTime, 'descendant PID with its start time is gone').not.toBe(
      before?.startTime,
    );
    expect(await isListening(port), 'descendant port is free').toBe(false);
    expect(await isListening(externalPort), 'reused listener survives').toBe(true);
    expect(external?.exitCode, 'reused process is alive').toBeNull();
  }, 90_000);
});
