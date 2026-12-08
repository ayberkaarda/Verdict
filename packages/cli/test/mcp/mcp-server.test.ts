import { mkdirSync, mkdtempSync, realpath, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ElicitRequestSchema,
  ListRootsRequestSchema,
  type ClientCapabilities,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEngineHandlers,
  schema,
  WorkspaceTrustStore,
  type DatabaseService,
} from '@verdict/core';
import { openDataDirDatabase, type RunStages } from '@verdict/cli';
import {
  createVerdictMcpServer,
  mcpCommand,
  NOT_FOUND,
  resolveLaunchGrants,
  type VerdictMcpServer,
} from '../../src/mcp/index.js';
import { withProbeStages } from '../fixtures/probe-stages.js';
import { stubStages, type StubLog } from './stages.js';

// The MCP server in process, over a linked transport pair, with engine stages that need no
// browser. Covers the grants and denials of SPEC §4.8 / PHASES Phase 4.

const ORIGIN = 'http://127.0.0.1:4100';

let base: string;
let dataDir: string;
let granted: string;
let project: string;
let outside: string;
let outsideProject: string;
let db: DatabaseService;
let log: StubLog;
const open: { server: VerdictMcpServer; client: Client }[] = [];

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'verdict-mcp-')));
  dataDir = join(base, 'data');
  granted = join(base, 'granted');
  project = join(granted, 'shop');
  outside = join(base, 'outside');
  outsideProject = join(outside, 'shop');
  for (const folder of [dataDir, project, outsideProject]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { dev: 'node server.js' } }),
    );
  }
  db = openDataDirDatabase(dataDir);
  log = { launches: [] };
});

afterEach(async () => {
  for (const { server, client } of open.splice(0)) {
    await client.close();
    await server.close();
  }
  db.close();
  rmSync(base, { recursive: true, force: true });
});

interface Connect {
  readonly roots?: string[];
  readonly origins?: string[];
  readonly stages?: RunStages;
  readonly capabilities?: ClientCapabilities;
  /** The answer to every approval request; recorded in `asked`. */
  readonly answer?: boolean | (() => Promise<boolean>);
  readonly clientRoots?: string[];
  /** `--allow-probes` origins, already canonical. */
  readonly allowProbes?: string[];
}

function pause(): { promise: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function connect(options: Connect = {}) {
  const grants = await resolveLaunchGrants(options.roots ?? [granted], options.origins ?? [ORIGIN]);
  if ('error' in grants) throw new Error(grants.error);
  const created = await createVerdictMcpServer({
    db,
    dataDir,
    grants,
    allowProbes: options.allowProbes,
    llm: { noLlm: true },
    stderr: process.stderr,
    env: {},
    engine: { stages: options.stages ?? stubStages(log) },
  });
  if ('error' in created) throw new Error(created.error);
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: options.capabilities ?? {} },
  );
  const asked: string[] = [];
  if (options.capabilities?.elicitation !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params.message);
      const approved =
        typeof options.answer === 'function' ? await options.answer() : options.answer;
      return approved === true
        ? { action: 'accept', content: { approve: true } }
        : { action: 'decline' };
    });
  }
  if (options.capabilities?.roots !== undefined) {
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: (options.clientRoots ?? []).map((path) => ({ uri: pathToFileURL(path).href })),
    }));
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await created.server.connect(serverSide);
  await client.connect(clientSide);
  open.push({ server: created, client });

  const call = async (name: string, args: Record<string, unknown>) => {
    const answer = await client.callTool({ name, arguments: args });
    const content = answer.content as { type: string; text: string }[];
    const text = content.map((item) => item.text).join('\n');
    return { isError: answer.isError === true, text };
  };
  return { client, call, asked, server: created };
}

interface RunReport {
  runId: string;
  status: string;
  failedResults: { resultId: string; slug: string; status: string }[];
}

async function attachRun(
  call: Awaited<ReturnType<typeof connect>>['call'],
  args: Record<string, unknown> = {},
): Promise<RunReport> {
  const answer = await call('run_verdict', { url: `${ORIGIN}/`, ...args });
  expect(answer.isError, answer.text).toBe(false);
  return JSON.parse(answer.text) as RunReport;
}

/** Stores source evidence for a result: a stack with a mapped location and a finding with a patch. */
function seedSourceEvidence(runId: string, resultId: string): void {
  db.sqlite
    .prepare(
      `insert into evidence (id, run_id, owner_kind, owner_id, kind, path_or_json)
       values (?, ?, 'result', ?, 'stack', ?)`,
    )
    .run(
      'stack-evidence-1',
      runId,
      resultId,
      JSON.stringify({
        id: 'stack#1',
        service: null,
        text: 'at load (src/secret-source.ts:3:1)',
        locations: [
          {
            file: 'src/secret-source.ts',
            line: 3,
            column: 1,
            source: 'server',
            via: 'server-stack',
            confidence: 0.9,
          },
        ],
      }),
    );
  db.sqlite
    .prepare(
      `insert into findings (id, run_id, result_id, page_id, source, severity, confidence, category,
        title, observations_json, hypothesis, recommendation, reproduction_steps_json, patch_diff,
        patch_status, files_json, critic_json, group_key, rule_id, target)
       values (?, ?, ?, null, 'llm', 'high', 0.9, 'backend', ?, ?, ?, ?, ?, ?,
        'applies', ?, '{}', 'g', null, null)`,
    )
    .run(
      'finding-source-1',
      runId,
      resultId,
      'const hiddenTitle = true',
      JSON.stringify([
        { text: 'Mapped to src/secret-source.ts:3:1', evidenceIds: ['stack-evidence-1'] },
      ]),
      'const x = readSecret() in src/secret-source.ts',
      'Guard src/secret-source.ts',
      JSON.stringify(['Open the local source module']),
      '--- a/src/secret-source.ts\n+++ b/src/secret-source.ts\n@@ -3 +3 @@\n-a\n+b\n',
      JSON.stringify(['src/secret-source.ts']),
    );
}

describe('verdict mcp tools', () => {
  it('lists the three tools with their input schemas', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'get_failure_bundle',
      'get_findings',
      'run_verdict',
    ]);
    const fields = Object.fromEntries(
      tools.map(
        (tool) => [tool.name, Object.keys(tool.inputSchema.properties ?? {}).sort()] as const,
      ),
    );
    expect(fields).toEqual({
      get_failure_bundle: ['resultId'],
      get_findings: ['limit', 'runId'],
      run_verdict: ['mode', 'projectPath', 'url', 'wait'],
    });
  });

  it('runs an attach run on a granted origin and reads its failure bundle', async () => {
    const { call } = await connect();
    const report = await attachRun(call);
    expect(report.status).toBe('completed');
    const failed = report.failedResults[0];
    expect(failed?.slug).toBe('smoke-about');

    const bundle = await call('get_failure_bundle', { resultId: failed?.resultId });
    expect(bundle.isError).toBe(false);
    const parsed = JSON.parse(bundle.text) as { runId: string; result: { status: string } };
    expect(parsed.runId).toBe(report.runId);
    expect(parsed.result.status).toBe('failed');

    const findings = await call('get_findings', { runId: report.runId });
    expect(findings.isError).toBe(false);
    expect(JSON.parse(findings.text)).toMatchObject({ run: { id: report.runId } });
    const runs = await call('get_findings', {});
    expect(JSON.parse(runs.text)).toMatchObject({ runs: [{ id: report.runId }] });
  });

  it('returns the run id at once when asked not to wait', async () => {
    const { call } = await connect();
    const answer = await call('run_verdict', { url: `${ORIGIN}/`, wait: false });
    expect(JSON.parse(answer.text)).toMatchObject({ status: 'running' });
  });

  it('validates inputs: unknown arguments cannot carry grants', async () => {
    const { call } = await connect();
    const widened = await call('run_verdict', {
      url: `${ORIGIN}/`,
      allowCloudProvider: 'https://api.example.test',
    });
    expect(widened.isError).toBe(true);
    const audit = await call('run_verdict', {
      url: `${ORIGIN}/`,
      mode: 'standard',
      allowAuditRegistry: ['https://registry.example.test'],
    });
    expect(audit.isError).toBe(true);
    const probes = await call('run_verdict', {
      url: `${ORIGIN}/`,
      mode: 'deep',
      probeOrigins: [ORIGIN],
    });
    expect(probes.isError).toBe(true);
    expect(probes.text).toContain('probeOrigins');
    const badId = await call('get_failure_bundle', { resultId: '../../etc/passwd' });
    expect(badId.isError).toBe(true);
    const badMode = await call('run_verdict', { url: `${ORIGIN}/`, mode: 'turbo' });
    expect(badMode.isError).toBe(true);
  });

  it('exposes finding verification and strips display controls with and without source access', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const owner = await connect();
    const { runId } = await attachRun(owner.call, { projectPath: project });
    const target = 'src/example\u001b[2K\nfile.js';
    // Controls become visible escapes; newlines stay (JSON escapes them in the result text).
    const displayed = 'src/example\\u001b[2K\nfile.js';
    db.db
      .insert(schema.findings)
      .values({
        id: 'scanner-finding-1',
        runId,
        source: 'scanner',
        severity: 'high',
        confidence: 0.9,
        category: 'security',
        title: 'Advisory\u009b\u202e title',
        observationsJson: JSON.stringify([
          { text: 'Verifier (vulnerable): first\n\tsecond\u2069', evidenceIds: ['page:page-1'] },
        ]),
        hypothesis: 'A string is evaluated as code.',
        recommendation: 'Use a fixed set of operations.',
        reproductionStepsJson: '[]',
        patchStatus: 'none',
        filesJson: JSON.stringify([target]),
        criticJson: 'null',
        groupKey: 'scanner-finding-1',
        ruleId: 'code.eval-non-literal',
        target,
        verification: 'deterministic',
      })
      .run();

    const full = await owner.call('get_findings', { runId });
    expect(full.isError).toBe(false);
    const fullFindings = (JSON.parse(full.text) as { findings: Record<string, unknown>[] })
      .findings;
    expect(fullFindings).toContainEqual(
      expect.objectContaining({
        verification: 'deterministic',
        target: displayed,
        title: 'Advisory\\u009b\\u202e title',
        files: [displayed],
        observations: [
          { text: 'Verifier (vulnerable): first\n\tsecond\\u2069', evidenceIds: ['page:page-1'] },
        ],
      }) as Record<string, unknown>,
    );

    const reader = await connect({ roots: [outside] });
    const scoped = await reader.call('get_findings', { runId });
    expect(scoped.isError).toBe(false);
    const scopedFindings = (JSON.parse(scoped.text) as { findings: Record<string, unknown>[] })
      .findings;
    expect(scopedFindings).toContainEqual(
      expect.objectContaining({ verification: 'deterministic', target: null }) as Record<
        string,
        unknown
      >,
    );
    expect(scoped.text).not.toContain(displayed);
  });
});

describe('verdict mcp probe authorisation', () => {
  async function probeSummary(runId: string) {
    const run = await createEngineHandlers({ db })['engine.runs.get']({ runId });
    return run?.scanner?.probes;
  }

  it('probes a Deep attach origin named by the launch flag', async () => {
    const { call, asked } = await connect({
      origins: ['http://127.0.0.1:80/', ORIGIN],
      allowProbes: ['http://127.0.0.1'],
      capabilities: { elicitation: { form: {} } },
      answer: true,
      stages: withProbeStages(stubStages(log)),
    });
    const { runId } = await attachRun(call, {
      mode: 'deep',
      url: 'http://127.0.0.1/landing?token=opaque-value',
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('Start a Deep run against http://127.0.0.1:80');
    expect(asked[0]).toContain('as allowed by --allow-probes');
    expect(asked[0]).not.toContain('opaque-value');
    expect(await probeSummary(runId)).toMatchObject({
      status: 'completed',
      origins: [{ origin: 'http://127.0.0.1', status: 'pre_authorised' }],
    });
  });

  it('never probes an approved Deep attach whose origin the launch flag did not name', async () => {
    const { call, asked } = await connect({
      allowProbes: ['http://127.0.0.1:4999'],
      capabilities: { elicitation: { form: {} } },
      answer: true,
      stages: withProbeStages(stubStages(log)),
    });
    const { runId } = await attachRun(call, { mode: 'deep' });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('Security probes will not run against it');
    expect(await probeSummary(runId)).toMatchObject({
      status: 'not_run',
      reason: 'not_authorised',
      origins: [
        { origin: ORIGIN, status: 'not_answered' },
        { origin: 'http://127.0.0.1:4999', status: 'not_in_origin_set' },
      ],
    });
  });

  it.each(['http://10.0.0.7:3000', 'http://127.0.0.1:3000/admin'])(
    'refuses to start with a launch probe origin that is not a plain loopback origin (%s)',
    async (origin) => {
      let text = '';
      const stderr = new Writable({
        write(chunk: Buffer, _encoding, done) {
          text += chunk.toString();
          done();
        },
      });
      const code = await mcpCommand(
        {
          root: [],
          origin: [],
          dataDir,
          allowCloudProvider: [],
          allowProbes: [origin],
          noLlm: true,
        },
        {
          stdin: Readable.from([]),
          stdout: new Writable({
            write(_chunk, _encoding, done) {
              done();
            },
          }),
          stderr,
        },
      );
      expect(code).toBe(2);
      expect(text).toContain('--allow-probes takes a plain loopback http(s) origin');
    },
  );

  it('refuses a Deep attach when pre-run approval is declined', async () => {
    const { call, asked } = await connect({
      capabilities: { elicitation: { form: {} } },
      answer: false,
    });
    expect(await call('run_verdict', { mode: 'deep', url: ORIGIN })).toEqual({
      isError: true,
      text: 'active probes were not approved',
    });
    expect(asked).toHaveLength(1);
  });

  it.each([
    { service: 'reused', allow: [ORIGIN], status: 'pre_authorised' },
    { service: 'reused', allow: ['http://127.0.0.1:4999'], status: 'not_answered' },
    { service: 'reused', allow: [], status: 'not_answered' },
    { service: 'managed', allow: [ORIGIN], status: 'managed' },
    { service: 'managed', allow: ['http://127.0.0.1:4999'], status: 'not_answered' },
    { service: 'managed', allow: [], status: 'not_answered' },
  ])(
    'probes a $service origin only when the launch flag names it ($allow)',
    async ({ service, allow, status }) => {
      await new WorkspaceTrustStore(db).grant(project);
      log.reuse = service === 'reused';
      const { call, asked } = await connect({
        capabilities: { elicitation: { form: {} } },
        // Every approval the client is asked for is given.
        answer: true,
        allowProbes: allow,
        stages: withProbeStages(stubStages(log)),
      });
      const run = await call('run_verdict', { mode: 'deep', projectPath: project });
      expect(run.isError, run.text).toBe(false);
      // The launch and the Deep run are approved; no question is asked about any origin.
      expect(asked).toHaveLength(2);
      expect(asked[1]).toContain(`Start a Deep run of ${project}`);
      expect(asked[1]).toContain(
        allow.length === 0 ? 'Security probes will not run' : 'as allowed by --allow-probes',
      );
      const { runId } = JSON.parse(run.text) as RunReport;
      const summary = await probeSummary(runId);
      expect(summary?.origins).toContainEqual({ origin: ORIGIN, status });
      if (status === 'not_answered') expect(summary?.status).toBe('not_run');
    },
  );
});

describe('verdict mcp denials', () => {
  it('denies lexical escapes and UNC or device project paths before native realpath', async () => {
    const { call } = await connect();
    const native = realpath.native;
    const remotePaths = ['\\\\remote\\share\\project', '\\\\?\\C:\\project', '\\??\\C:\\project'];
    const check = vi.spyOn(realpath, 'native').mockImplementation((input, callback) => {
      if (typeof input === 'string' && remotePaths.includes(input)) {
        callback(new Error('unexpected filesystem access'), '');
        return;
      }
      native(input, callback);
    });
    try {
      for (const projectPath of [outsideProject, ...remotePaths]) {
        expect(await call('run_verdict', { url: `${ORIGIN}/`, projectPath })).toEqual({
          isError: true,
          text: 'projectPath is outside the granted roots',
        });
        expect(check.mock.calls.map(([input]) => input)).not.toContain(projectPath);
      }
    } finally {
      check.mockRestore();
    }
  });

  it('refuses a url on an origin that is not granted', async () => {
    const { call } = await connect();
    const answer = await call('run_verdict', { url: 'http://127.0.0.1:4999/' });
    expect(answer).toEqual({ isError: true, text: 'the url is not on a granted origin' });
  });

  it('refuses a projectPath outside the configured roots', async () => {
    const { call } = await connect({
      capabilities: { elicitation: { form: {} } },
      answer: true,
    });
    const attach = await call('run_verdict', { url: `${ORIGIN}/`, projectPath: outsideProject });
    expect(attach).toEqual({ isError: true, text: 'projectPath is outside the granted roots' });
    const managed = await call('run_verdict', { projectPath: outsideProject });
    expect(managed).toEqual({ isError: true, text: 'projectPath is outside the granted roots' });
    const traversal = await call('run_verdict', {
      projectPath: join(project, '..', '..', 'outside'),
    });
    expect(traversal.isError).toBe(true);
    expect(log.launches).toEqual([]);
  });

  it('refuses a managed launch when the client has no approval channel', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const { call } = await connect();
    const answer = await call('run_verdict', { projectPath: project });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain('no approval channel');
    expect(log.launches).toEqual([]);
  });

  it('refuses a managed launch of an untrusted folder even with approval', async () => {
    const { call, asked } = await connect({
      capabilities: { elicitation: { form: {} } },
      answer: true,
    });
    const answer = await call('run_verdict', { projectPath: project });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain('not a trusted workspace');
    expect(asked).toEqual([]);
    expect(log.launches).toEqual([]);
  });

  it('launches a trusted folder only after the user approves in the client', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const declined = await connect({ capabilities: { elicitation: { form: {} } }, answer: false });
    const refused = await declined.call('run_verdict', { projectPath: project });
    expect(refused).toEqual({ isError: true, text: 'the launch was not approved' });
    expect(declined.asked[0]).toContain(project);
    expect(log.launches).toEqual([]);

    const approved = await connect({ capabilities: { elicitation: { form: {} } }, answer: true });
    const answer = await approved.call('run_verdict', { projectPath: project });
    expect(answer.isError, answer.text).toBe(false);
    expect(log.launches).toEqual(['web']);
  });

  it('records a refusal made because the client has no approval channel', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const { call } = await connect();
    expect((await call('run_verdict', { projectPath: project })).isError).toBe(true);
    const rows = db.sqlite
      .prepare("select decision, action, path from consent_history where kind = 'mcp_approval'")
      .all();
    expect(rows).toEqual([{ decision: 'declined', action: 'managed_launch', path: project }]);
  });

  it('keeps an approval when its history entry cannot be written', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    db.sqlite.exec(
      "create trigger fail_history before insert on consent_history begin select raise(abort, 'busy'); end",
    );
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      const approved = await connect({ capabilities: { elicitation: { form: {} } }, answer: true });
      const answer = await approved.call('run_verdict', { projectPath: project });
      expect(answer.isError, answer.text).toBe(false);
      expect(log.launches).toEqual(['web']);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses deep mode (active probes) without an approval channel', async () => {
    const { call } = await connect();
    const answer = await call('run_verdict', { url: `${ORIGIN}/`, mode: 'deep' });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain('active probes');
  });

  it('answers a bundle id from a project outside the grants like a missing one', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const owner = await connect();
    const report = await attachRun(owner.call, { projectPath: project });
    const resultId = report.failedResults[0]?.resultId;

    const stranger = await connect({ roots: [outside], origins: ['http://127.0.0.1:4200'] });
    const foreign = await stranger.call('get_failure_bundle', { resultId });
    const missing = await stranger.call('get_failure_bundle', { resultId: 'no-such-result' });
    expect(foreign).toEqual({ isError: true, text: NOT_FOUND });
    expect(missing).toEqual(foreign);
    const findings = await stranger.call('get_findings', { runId: report.runId });
    expect(findings).toEqual({ isError: true, text: NOT_FOUND });
    const runs = await stranger.call('get_findings', {});
    expect(JSON.parse(runs.text)).toEqual({ runs: [] });
  });

  it('hides source evidence of an attach run whose project folder is outside the roots', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const owner = await connect();
    const report = await attachRun(owner.call, { projectPath: project });
    const resultId = report.failedResults[0]?.resultId ?? '';
    seedSourceEvidence(report.runId, resultId);

    const full = await owner.call('get_failure_bundle', { resultId });
    expect(full.text).toContain('src/secret-source.ts');
    expect(JSON.parse(full.text)).toMatchObject({ locations: { status: 'mapped' } });

    // Same origin granted, but the project folder is not inside this server's roots.
    const other = await connect({ roots: [outside] });
    const bundle = await other.call('get_failure_bundle', { resultId });
    expect(bundle.isError).toBe(false);
    const parsed = JSON.parse(bundle.text) as {
      locations: unknown;
      evidence: { kind: string }[];
      findings: { patch: string | null; files: string[]; hasPatch: boolean }[];
    };
    expect(parsed.locations).toEqual({ status: 'unknown' });
    expect(parsed.evidence.map((entry) => entry.kind)).not.toContain('stack');
    expect(parsed.findings[0]).toMatchObject({ patch: null, files: [], hasPatch: false });
    expect(bundle.text).not.toContain('secret-source');
    expect(bundle.text).not.toMatch(/hiddenTitle|local source module/);
    const findings = await other.call('get_findings', { runId: report.runId });
    expect(findings.text).not.toContain('secret-source');
    expect(findings.text).not.toMatch(/hiddenTitle|local source module/);
  });

  it('intersects client roots with workspace trust when exposing historical source', async () => {
    const trust = new WorkspaceTrustStore(db);
    await trust.grant(project);
    const owner = await connect();
    const report = await attachRun(owner.call, { projectPath: project });
    const resultId = report.failedResults[0]?.resultId ?? '';
    seedSourceEvidence(report.runId, resultId);
    const reader = await connect({
      roots: [],
      capabilities: { roots: {} },
      clientRoots: [granted],
    });
    expect((await reader.call('get_failure_bundle', { resultId })).text).toContain('secret-source');
    await trust.revoke(project);
    const bundle = await reader.call('get_failure_bundle', { resultId });
    expect(bundle.isError).toBe(false);
    expect(bundle.text).not.toContain('secret-source');
    expect((await reader.call('get_findings', { runId: report.runId })).text).not.toContain(
      'secret-source',
    );
    expect(await reader.call('run_verdict', { projectPath: project, url: ORIGIN })).toEqual({
      isError: true,
      text: 'projectPath is not a trusted workspace',
    });
  });

  it('rechecks client grants after launch approval', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const asked = pause();
    const approval = pause();
    const roots = [granted];
    const { client, call } = await connect({
      roots: [],
      clientRoots: roots,
      capabilities: { roots: { listChanged: true }, elicitation: { form: {} } },
      answer: async () => {
        asked.release();
        await approval.promise;
        return true;
      },
    });
    const starting = call('run_verdict', { projectPath: project });
    try {
      await asked.promise;
      roots.length = 0;
      await client.sendRootsListChanged();
      await call('get_findings', {});
    } finally {
      approval.release();
    }
    expect(await starting).toEqual({
      isError: true,
      text: 'projectPath is outside the granted roots',
    });
    expect(log.launches).toEqual([]);
  });

  it('supersedes a pending roots refresh when a newer list arrives', async () => {
    const { client, call, server } = await connect({
      roots: [],
      capabilities: { roots: { listChanged: true } },
      clientRoots: [granted],
    });
    await call('get_findings', {});
    const refreshing = pause();
    const stale = pause();
    let staleSignal: AbortSignal | undefined;
    const list = vi
      .spyOn(server.server.server, 'listRoots')
      .mockImplementationOnce(async (_params, options) => {
        staleSignal = options?.signal;
        refreshing.release();
        await stale.promise;
        return { roots: [{ uri: pathToFileURL(granted).href }] };
      })
      .mockResolvedValueOnce({ roots: [] });
    try {
      await client.sendRootsListChanged();
      await refreshing.promise;
      await client.sendRootsListChanged();
      await call('get_findings', {});
      expect(staleSignal?.aborted).toBe(true);
      expect(server.grants().roots).toEqual([]);
    } finally {
      stale.release();
      list.mockRestore();
    }
  });

  it('returns not found when client roots are revoked before a waiting report', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const launched = pause();
    const finish = pause();
    log.beforeLaunch = async () => {
      launched.release();
      await finish.promise;
      throw new Error(`private startup detail in ${project}`);
    };
    const roots = [granted];
    const { client, call } = await connect({
      roots: [],
      clientRoots: roots,
      capabilities: { roots: { listChanged: true }, elicitation: { form: {} } },
      answer: true,
    });
    const waiting = call('run_verdict', { projectPath: project });
    try {
      await launched.promise;
      roots.length = 0;
      await client.sendRootsListChanged();
      await call('get_findings', {});
    } finally {
      finish.release();
    }
    expect(await waiting).toEqual({ isError: true, text: NOT_FOUND });
  });

  it('uses the client roots when no root was given at launch', async () => {
    await new WorkspaceTrustStore(db).grant(project);
    const { call } = await connect({
      roots: [],
      capabilities: { roots: { listChanged: true } },
      clientRoots: [granted],
    });
    const inside = await attachRun(call, { projectPath: project });
    expect(inside.status).toBe('completed');
    const outsideAnswer = await call('run_verdict', {
      url: `${ORIGIN}/`,
      projectPath: outsideProject,
    });
    expect(outsideAnswer.isError).toBe(true);
  });
});
