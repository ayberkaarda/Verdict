import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contract, type RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { createEngineHandlers } from '../../src/engine/handlers.js';
import { NODE_MISSING_MESSAGE } from '../../src/orchestrator/index.js';
import { setBundledRuntime } from '../../src/policy/bundled-runtime.js';
import { fakeTool, pathOf, tempDir } from '../provisioning/helpers.js';
import { fakeBrowser, fakePage, fakeStages, makeDataDir, makeProject, memoryDb } from './fakes.js';

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;
let host: ReturnType<typeof tempDir>;

beforeEach(() => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  host = tempDir('verdict-host-');
});

afterEach(() => {
  setBundledRuntime(undefined);
  db.close();
  project.cleanup();
  data.cleanup();
  host.cleanup();
});

function handlersWithPath(env: NodeJS.ProcessEnv, onDone?: (summary: RunSummary) => void) {
  const { stages } = fakeStages(fakeBrowser({ pages: [fakePage('http://localhost:3000/')] }).stage);
  return createEngineHandlers({
    db,
    runs: {
      dataDir: data.dir,
      stages,
      ...(onDone === undefined
        ? {}
        : {
            onRunDone: (_runId, summary) => {
              onDone(summary);
            },
          }),
    },
    provisioning: { env, readVersion: () => Promise.resolve(null) },
  });
}

async function trust(handlers: ReturnType<typeof handlersWithPath>): Promise<void> {
  const status = await handlers['engine.workspace.trustStatus']({ path: project.root });
  await handlers['engine.workspace.trust']({
    path: project.root,
    scriptsHash: status.scriptsHash,
    lockfileHash: status.lockfileHash,
  });
}

describe('managed launch without Node on the host', () => {
  // The packaged engine runs on its own Node, which is never the host's.
  beforeEach(() => {
    setBundledRuntime(process.execPath);
  });

  it('refuses a managed run with node_missing, even with Node inside the project', async () => {
    // Only the project itself has a Node: its node_modules/.bin and a shim folder.
    const localBin = join(project.root, 'node_modules', '.bin');
    fakeTool(localBin, 'node');
    const shims = join(project.root, 'bin');
    fakeTool(shims, 'node');
    const hostBin = join(host.dir, 'bin');
    fakeTool(hostBin, 'pnpm');
    const handlers = handlersWithPath(pathOf(localBin, shims, hostBin));
    await trust(handlers);

    const result = await handlers['engine.run.start']({
      target: { kind: 'managed', projectPath: project.root },
      mode: 'quick',
    });
    expect(contract['engine.run.start'].result.parse(result)).toEqual({
      ok: false,
      code: 'node_missing',
      message: NODE_MISSING_MESSAGE,
    });
    const status = await handlers['engine.provisioning.status']({});
    expect(status.managedLaunch).toBe(false);
    expect(status.tools[0]).toEqual({ name: 'node', found: false });
  });

  it('refuses before asking for workspace trust', async () => {
    const handlers = handlersWithPath(pathOf());
    await expect(
      handlers['engine.run.start']({
        target: { kind: 'managed', projectPath: project.root },
        mode: 'quick',
      }),
    ).resolves.toMatchObject({ ok: false, code: 'node_missing' });
  });

  it('still allows attach runs', async () => {
    let finished: ((summary: RunSummary) => void) | undefined;
    const done = new Promise<RunSummary>((resolve) => {
      finished = resolve;
    });
    const handlers = handlersWithPath(pathOf(), (summary) => finished?.(summary));
    const result = await handlers['engine.run.start']({
      target: { kind: 'attach', url: 'http://localhost:3000/' },
      mode: 'quick',
    });
    expect(result).toMatchObject({ ok: true });
    await done;
  });

  it('starts a managed run when Node is on the host PATH', async () => {
    const hostBin = join(host.dir, 'bin');
    fakeTool(hostBin, 'node');
    fakeTool(hostBin, 'pnpm');
    let finished: ((summary: RunSummary) => void) | undefined;
    const done = new Promise<RunSummary>((resolve) => {
      finished = resolve;
    });
    const handlers = handlersWithPath(pathOf(hostBin), (summary) => finished?.(summary));
    await trust(handlers);
    const result = await handlers['engine.run.start']({
      target: { kind: 'managed', projectPath: project.root },
      mode: 'quick',
    });
    expect(result).toMatchObject({ ok: true });
    await done;
  });

  it("refuses a managed run when only the app's bundled Node is on PATH, and still attaches", async () => {
    // The packaged install: its own Node next to the shell, the host has a package manager only.
    const install = dirname(process.execPath);
    const hostBin = join(host.dir, 'bin');
    fakeTool(hostBin, 'pnpm');
    let finished: ((summary: RunSummary) => void) | undefined;
    const done = new Promise<RunSummary>((resolve) => {
      finished = resolve;
    });
    const handlers = handlersWithPath(pathOf(install, hostBin), (summary) => finished?.(summary));
    await trust(handlers);

    await expect(
      handlers['engine.run.start']({
        target: { kind: 'managed', projectPath: project.root },
        mode: 'quick',
      }),
    ).resolves.toEqual({ ok: false, code: 'node_missing', message: NODE_MISSING_MESSAGE });
    const status = await handlers['engine.provisioning.status']({});
    expect(status.tools[0]).toEqual({ name: 'node', found: false });
    expect(status.managedLaunch).toBe(false);

    const attach = await handlers['engine.run.start']({
      target: { kind: 'attach', url: 'http://localhost:3000/' },
      mode: 'quick',
    });
    expect(attach).toMatchObject({ ok: true });
    await done;
  });
});

describe('one definition of the host Node for the check and the launch', () => {
  it("accepts the engine's own Node when it is not the bundled runtime", async () => {
    // A CLI started by absolute path: no Node on PATH, but the engine's Node is the host's.
    const hostBin = join(host.dir, 'bin');
    fakeTool(hostBin, 'pnpm');
    let finished: ((summary: RunSummary) => void) | undefined;
    const done = new Promise<RunSummary>((resolve) => {
      finished = resolve;
    });
    const handlers = handlersWithPath(pathOf(hostBin), (summary) => finished?.(summary));
    await trust(handlers);
    const result = await handlers['engine.run.start']({
      target: { kind: 'managed', projectPath: project.root },
      mode: 'quick',
    });
    expect(result).toMatchObject({ ok: true });
    await done;
  });

  it.runIf(process.platform === 'win32')(
    'refuses a node.bat the launch resolver would not use',
    async () => {
      setBundledRuntime(process.execPath);
      const hostBin = join(host.dir, 'bin');
      fakeTool(hostBin, 'pnpm');
      writeFileSync(join(hostBin, 'node.bat'), '');
      const handlers = handlersWithPath(pathOf(hostBin));
      await trust(handlers);
      await expect(
        handlers['engine.run.start']({
          target: { kind: 'managed', projectPath: project.root },
          mode: 'quick',
        }),
      ).resolves.toMatchObject({ ok: false, code: 'node_missing' });
    },
  );
});
