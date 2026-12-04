import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunEvent, RunSummary } from '@verdict/shared';
import type { DatabaseService } from '../../src/db/database.js';
import { createDefaultStages, RunOrchestrator } from '../../src/orchestrator/index.js';
import type { ConfirmationPort, ConfirmationRequest } from '../../src/policy/confirmation.js';
import type { ProcessTable } from '../../src/process/types.js';
import {
  collect,
  demoPlan,
  fakeBrowser,
  fakePage,
  makeDataDir,
  makeProject,
  memoryDb,
} from './fakes.js';

// SPEC §3.4: a listener on a service's expected port is reused automatically only when Verdict
// can identify it; an unidentified one needs an explicit `reuse-listener` confirmation. Without
// it the service fails with a clear reason instead of testing whatever holds the port.

const PORT = demoPlan.services[0]?.expectedPort ?? 3000;
const PID = 424_242;

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(() => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
});

afterEach(() => {
  db.close();
  project.cleanup();
  data.cleanup();
});

/** A process table where `PID` listens on `PORT`, running `argv`. Nothing else exists. */
function tableWithListener(argv: readonly string[]): ProcessTable {
  const info = { pid: PID, ppid: 1, startTime: '1000' };
  return {
    snapshot: () => Promise.resolve([info]),
    get: (pid) => Promise.resolve(pid === PID ? info : undefined),
    listeners: () => Promise.resolve([{ port: PORT, pid: PID, address: '127.0.0.1', family: 4 }]),
    commandLine: (pid) => Promise.resolve(pid === PID ? argv.join(' ') : undefined),
    commandArgs: (pid) => Promise.resolve(pid === PID ? [...argv] : undefined),
    dispose: () => Promise.resolve(),
  };
}

function recordingPort(answer: (request: ConfirmationRequest) => boolean): {
  port: ConfirmationPort;
  asked: ConfirmationRequest[];
} {
  const asked: ConfirmationRequest[] = [];
  return {
    asked,
    port: {
      confirm: (request) => {
        asked.push(request);
        return Promise.resolve(answer(request));
      },
    },
  };
}

async function run(
  argv: readonly string[],
  confirm: ConfirmationPort | undefined,
): Promise<{ events: RunEvent[]; summary: RunSummary }> {
  const browser = fakeBrowser({ pages: [fakePage(`http://localhost:${String(PORT)}/`)] });
  const real = createDefaultStages({ db, processTable: () => tableWithListener(argv) });
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages: {
      ...real,
      browser: browser.stage,
      discover: () =>
        Promise.resolve({
          projectName: 'demo',
          fingerprint: 'sha256:demo',
          cacheHit: true,
          launchPlan: demoPlan,
          routes: ['/'],
          dynamicSecrets: [],
        }),
    },
    ...(confirm === undefined ? {} : { prompts: { confirm } }),
  });
  const { events, listener } = collect();
  const handle = await orchestrator.start(
    { target: { kind: 'managed', projectPath: project.root }, trustWorkspace: true },
    listener,
  );
  return { events, summary: await handle.done };
}

function statuses(events: readonly RunEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === 'service_status' ? [`${event.service}:${event.status}`] : [],
  );
}

describe('RunOrchestrator: reuse of a listener on the expected port', () => {
  it('fails the service when an unidentified listener is not explicitly confirmed', async () => {
    // Approves everything except the reuse kind, like `--yes` without `--reuse-unidentified`.
    const { port, asked } = recordingPort((request) => request.kind !== 'reuse-listener');
    const { events, summary } = await run(
      ['node', join(realpathSync.native(data.dir), 'other-app.js')],
      port,
    );
    expect(asked.map((request) => request.kind)).toEqual(['reuse-listener']);
    expect(statuses(events)).not.toContain('web:reused');
    const failed = events.find(
      (event) => event.type === 'service_status' && event.status === 'failed',
    );
    expect(failed).toMatchObject({
      service: 'web',
      detail: expect.stringContaining(
        `port ${String(PORT)} is held by an unidentified process`,
      ) as unknown,
    });
    expect(summary.partialReason).toBe('startup');
    expect(summary.pages).toEqual([]);
    expect(summary.services[0]?.detail).toContain('held by an unidentified process');
    expect(summary.diagnosis.join('\n')).toContain('held by an unidentified process');
  }, 30_000);

  it('fails the service with the default (declining) port', async () => {
    const { events } = await run(
      ['node', join(realpathSync.native(data.dir), 'other-app.js')],
      undefined,
    );
    expect(statuses(events)).toContain('web:failed');
    expect(statuses(events)).not.toContain('web:reused');
  }, 30_000);

  it('reuses an unidentified listener only after the explicit reuse confirmation', async () => {
    const { port, asked } = recordingPort((request) => request.kind === 'reuse-listener');
    const { events, summary } = await run(
      ['node', join(realpathSync.native(data.dir), 'other-app.js')],
      port,
    );
    expect(asked).toEqual([
      expect.objectContaining({ kind: 'reuse-listener', service: 'web', port: PORT, pid: PID }),
    ]);
    expect(statuses(events)).toContain('web:reused');
    expect(summary.partialReason).toBeNull();
    expect(summary.pages).toHaveLength(1);
  }, 30_000);

  it('reuses an identified listener (the project) without asking', async () => {
    const { port, asked } = recordingPort(() => false);
    const { events, summary } = await run(
      ['node', join(realpathSync.native(project.root), 'server.js')],
      port,
    );
    expect(asked).toEqual([]);
    expect(statuses(events)).toContain('web:reused');
    expect(summary.pages).toHaveLength(1);
  }, 30_000);
});
