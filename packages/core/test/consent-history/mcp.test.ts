import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createVerdictMcpServer, type VerdictMcpServer } from '../../../cli/src/mcp/server.js';
import { listConsentHistory } from '../../src/consent-history/index.js';
import { createDatabase, type DatabaseService } from '../../src/db/database.js';
import { runs } from '../../src/db/schema.js';
import { createDefaultStages, type RunStages } from '../../src/orchestrator/stages.js';
import { WorkspaceTrustStore } from '../../src/trust/trust-store.js';

type Transport = Parameters<VerdictMcpServer['server']['connect']>[0];
type Message = Parameters<Transport['send']>[0];

/** In-process MCP host that replies to elicitation and collects tool responses. */
function host(answers: boolean[]) {
  const pending = new Map<number, (response: Message) => void>();
  let id = 0;
  const transport: Transport = {
    start: () => Promise.resolve(),
    close() {
      transport.onclose?.();
      return Promise.resolve();
    },
    send(message) {
      if ('method' in message && message.method === 'elicitation/create' && 'id' in message) {
        const answer = answers.shift();
        if (answer === undefined) throw new Error('Unexpected elicitation');
        const result = answer
          ? { action: 'accept', content: { approve: true } }
          : { action: 'decline' };
        queueMicrotask(() => transport.onmessage?.({ jsonrpc: '2.0', id: message.id, result }));
      } else if ('id' in message && typeof message.id === 'number') {
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
      return Promise.resolve();
    },
  };
  const request = (method: string, params: Record<string, unknown>): Promise<Message> => {
    const requestId = ++id;
    return new Promise((resolve) => {
      pending.set(requestId, resolve);
      transport.onmessage?.({ jsonrpc: '2.0', id: requestId, method, params });
    });
  };
  return { transport, request };
}

let db: DatabaseService;
let root: string;
let server: VerdictMcpServer | undefined;

beforeEach(() => {
  db = createDatabase({ filePath: ':memory:' });
  root = mkdtempSync(join(tmpdir(), 'verdict-consent-mcp-'));
  server = undefined;
});

afterEach(async () => {
  await server?.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

it('records MCP decisions with their actions, targets and known run ids', async () => {
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { dev: 'node server.js' } }),
  );
  const { snapshot } = await new WorkspaceTrustStore(db).grant(root);
  const path = snapshot.canonicalPath;
  const origin = 'http://127.0.0.1:4100';
  const stages: RunStages = {
    ...createDefaultStages({ db }),
    discover: () =>
      Promise.resolve({
        projectName: 'demo',
        fingerprint: 'sha256:fake',
        cacheHit: false,
        routes: [],
        dynamicSecrets: [],
        launchPlan: {
          kind: 'single',
          services: [
            {
              name: 'web',
              cwd: '.',
              command: { pm: 'npm', verb: 'run', script: 'dev' },
              healthPath: '/',
              servesHtml: true,
            },
          ],
          entryService: 'web',
        },
      }),
    createApp: ({ confirm }) => ({
      launch: async () => {
        await confirm.confirm({
          kind: 'reuse-listener',
          service: 'web',
          port: 4100,
          pid: undefined,
        });
        await confirm.confirm({
          kind: 'risky-script',
          cwd: path,
          script: 'dev',
          body: 'seed-script-secret',
          markers: ['&&'],
        });
        return [];
      },
      teardown: () => Promise.resolve({ survivors: [], busyPorts: [], unverifiable: 0 }),
    }),
  };
  const created = await createVerdictMcpServer({
    db,
    dataDir: root,
    grants: { roots: [path], origins: [origin] },
    llm: { noLlm: true },
    stderr: process.stderr,
    env: {},
    engine: { stages },
  });
  if ('error' in created) throw new Error(created.error);
  server = created;
  const answers = [false, false, true, false, true];
  const { transport, request } = host(answers);
  await server.server.connect(transport);
  const handshake = await request('initialize', {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'test-host', version: '1.0.0' },
    capabilities: { elicitation: { form: {} } },
  });
  expect(handshake).toHaveProperty('result');
  transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const run = (args: Record<string, unknown>): Promise<Message> =>
    request('tools/call', { name: 'run_verdict', arguments: args });

  expect(await run({ url: `${origin}/?token=seed-url-secret`, mode: 'deep' })).toMatchObject({
    result: { isError: true },
  });
  expect(await run({ projectPath: path })).toMatchObject({ result: { isError: true } });
  expect(await run({ projectPath: path, wait: true })).toHaveProperty('result');
  expect(answers).toHaveLength(0);

  const entries = listConsentHistory(db, { kind: 'mcp_approval' }).entries;
  const storedRun = db.db.select({ id: runs.id }).from(runs).get();
  if (storedRun === undefined) throw new Error('Expected a stored run');
  expect(entries).toHaveLength(5);
  const decisions = entries.map(({ action, decision, path, origin, runId }) => ({
    action,
    decision,
    path,
    origin,
    runId,
  }));
  expect(decisions).toEqual(
    expect.arrayContaining([
      { action: 'deep_run', decision: 'declined', origin, path: null, runId: null },
      { action: 'managed_launch', decision: 'declined', path, origin: null, runId: null },
      { action: 'managed_launch', decision: 'granted', path, origin: null, runId: null },
      { action: 'reuse_listener', decision: 'declined', path, origin: null, runId: storedRun.id },
      { action: 'risky_script', decision: 'granted', path, origin: null, runId: storedRun.id },
    ]),
  );
  expect(JSON.stringify(entries)).not.toContain('seed-');
}, 15_000);
