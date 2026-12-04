import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  contract,
  dispatchRequest,
  FindingSchema,
  type JsonRpcResponse,
  type RunExport,
} from '@verdict/shared';
import type { FindingDraft } from '../../src/analysis/finding-schema.js';
import type { ActionHistoryEntry, SpecResult } from '../../src/browser/index.js';
import { findingMapper } from '../../src/db/mappers/index.js';
import { OriginSet } from '../../src/network/origin-set.js';
import {
  FailureAnalysis,
  type AnalysisCandidate,
} from '../../src/orchestrator/failure-analysis.js';
import { createRedactor } from '../../src/security/redactor.js';
import {
  APP_TS,
  compileTs,
  createWorkspace,
  positionOf,
} from '../analysis/stack-mapper/helpers.js';
import { startServer } from '../network/servers.js';
import { fakeResult } from '../orchestrator/fakes.js';
import { findings } from '../../src/db/schema.js';
import { createEngineHandlers, type EngineHandlers } from '../../src/engine/handlers.js';
import { EVIDENCE_IMAGE_MAX_BYTES, EVIDENCE_TEXT_MAX_CHARS } from '../../src/engine/history.js';
import { EvidenceWriter } from '../../src/browser/evidence.js';
import { SpecStore } from '../../src/memory/index.js';
import {
  DYNAMIC_SECRET,
  healedClick,
  JPEG,
  makeSpec,
  PATTERN_SECRET,
  PROJECT_PATH,
  result,
  seedHistory,
  type Seeded,
} from './history-seed.js';

// The run history methods as the renderer reaches them: JSON-RPC requests through
// `dispatchRequest` with the shared contract, answered by the core handlers over a seeded
// database and data directory. The serialized responses are what crosses the engine protocol.

let seeded: Seeded;
let handlers: EngineHandlers;
const wire: string[] = [];
let nextId = 1;

beforeEach(async () => {
  seeded = await seedHistory();
  wire.length = 0;
  handlers = createEngineHandlers({
    db: seeded.db,
    now: () => 1_900_000_000_000,
    engineVersion: '9.9.9',
    runs: { dataDir: seeded.dataDir, extraSecrets: [DYNAMIC_SECRET] },
  });
});

afterEach(() => {
  seeded.close();
});

async function call(method: string, params: unknown): Promise<unknown> {
  const response: JsonRpcResponse = await dispatchRequest(contract, handlers, {
    jsonrpc: '2.0',
    id: (nextId += 1),
    method,
    params,
  });
  wire.push(JSON.stringify(response));
  if ('error' in response) throw new Error(`${method}: ${response.error.message}`);
  return response.result;
}

function expectClean(text: string): void {
  expect(text).not.toContain(PATTERN_SECRET);
  expect(text).not.toContain(DYNAMIC_SECRET);
  expect(text).not.toContain(PROJECT_PATH);
  // No path of the data directory (its unique folder name), canonical or not.
  expect(text).not.toContain(basename(seeded.dataDir));
}

interface ListResult {
  runs: { id: string; tests: Record<string, number>; findings: Record<string, number> }[];
  nextCursor: string | null;
}

describe('engine.runs.list / engine.runs.get', () => {
  it('lists runs newest first with counts, filters by project and pages with a cursor', async () => {
    const all = (await call('engine.runs.list', {})) as ListResult;
    expect(all.runs.map((run) => run.id)).toEqual(['run-2', 'run-other', 'run-1']);
    expect(all.nextCursor).toBeNull();

    const first = (await call('engine.runs.list', {
      projectId: seeded.projectId,
      limit: 1,
    })) as ListResult;
    expect(first.runs).toHaveLength(1);
    expect(first.runs[0]).toMatchObject({
      id: 'run-2',
      projectName: 'shop',
      target: { kind: 'managed', url: null },
      status: 'completed',
      score: { overall: 0.6 },
      tests: { total: 4, passed: 2, failed: 1, flaky: 1, skipped: 0, timeout: 0, healed: 1 },
      findings: { total: 2, high: 1, low: 1, critical: 0, medium: 0 },
    });
    expect(first.nextCursor).not.toBeNull();
    const second = (await call('engine.runs.list', {
      projectId: seeded.projectId,
      limit: 1,
      cursor: first.nextCursor,
    })) as ListResult;
    expect(second.runs.map((run) => run.id)).toEqual(['run-1']);
    expect(second.nextCursor).toBeNull();
    await expect(call('engine.runs.list', { cursor: '../x' })).rejects.toThrow(/Invalid params/);
    expectClean(wire.join('\n'));
  });

  it('returns a run with pages, results, executed revisions and pending heals', async () => {
    const detail = (await call('engine.runs.get', { runId: seeded.run2 })) as {
      pages: { screenshotEvidenceId: string | null; axeViolations: number }[];
      results: {
        id: string;
        slug: string;
        revision: number;
        status: string;
        healPending: boolean;
        findings: number;
        errorMessage: string | null;
      }[];
      findingsBySource: Record<string, number>;
    };
    expect(detail.pages).toEqual([
      expect.objectContaining({
        screenshotEvidenceId: seeded.evidence.pageScreenshot,
        axeViolations: 1,
      }),
    ]);
    expect(detail.results.map((r) => [r.slug, r.status, r.revision, r.healPending])).toEqual([
      ['login-works', 'passed', 1, true],
      ['cart-works', 'passed', 1, false],
      ['home-loads', 'failed', 1, false],
      ['search-works', 'flaky', 1, false],
    ]);
    expect(detail.results.find((r) => r.slug === 'home-loads')?.findings).toBe(1);
    expect(detail.results.find((r) => r.slug === 'home-loads')?.errorMessage).toContain('500');
    expect(detail.findingsBySource).toEqual({ llm: 1, runner: 1 });
    await expect(call('engine.runs.get', { runId: 'missing' })).resolves.toBeNull();
    expectClean(wire.join('\n'));
  });
});

describe('engine.findings.list / engine.bundle.get', () => {
  it('lists findings most severe first with their spec', async () => {
    const { findings: list } = (await call('engine.findings.list', { runId: seeded.run2 })) as {
      findings: { id: string; specSlug: string | null; hasPatch: boolean; files: string[] }[];
    };
    expect(list.map((f) => [f.id, f.specSlug, f.hasPatch])).toEqual([
      ['finding-llm', 'home-loads', true],
      ['finding-runner', 'search-works', false],
    ]);
    // An absolute file never reaches the renderer.
    expect(list[0]?.files).toEqual(['src/server/routes.ts']);
    expectClean(wire.join('\n'));
  });

  it('builds the failure bundle with steps, finding, patch, critic, locations and evidence', async () => {
    const bundle = (await call('engine.bundle.get', { resultId: seeded.results.home2 })) as {
      spec: { slug: string; revision: number; steps: { action: string }[] };
      actionHistory: unknown[];
      failingStep: { index: number; action: string; error: string } | null;
      findings: {
        id: string;
        patch: string | null;
        patchStatus: string;
        critic: {
          files: { file: string | null; status: string; hunks: number }[];
          droppedFiles: number;
          confidence: { final: number | null };
        } | null;
        observations: { evidenceIds: string[] }[];
      }[];
      locations: unknown;
      evidence: {
        id: string;
        kind: string;
        storage: string;
        name: string | null;
        bytes: number | null;
        available: boolean;
      }[];
      screenshotEvidenceId: string | null;
    };
    expect(bundle.spec).toMatchObject({ slug: 'home-loads', revision: 1 });
    expect(bundle.spec.steps.map((step) => step.action)).toEqual(['goto', 'expect_visible']);
    expect(bundle.actionHistory).toHaveLength(2);
    expect(bundle.failingStep).toMatchObject({ index: 1, action: 'expect_visible' });
    expect(bundle.failingStep?.error).toContain('[REDACTED');
    const [finding] = bundle.findings;
    expect(finding?.patch).toContain('+++ b/src/server/routes.ts');
    expect(finding?.patchStatus).toBe('applies');
    expect(finding?.critic).toMatchObject({
      files: [{ file: 'src/server/routes.ts', status: 'applies', hunks: 1 }],
      droppedFiles: 1,
      confidence: { final: 0.7 },
    });
    expect(finding?.observations[0]?.evidenceIds).toEqual([seeded.evidence.console]);
    expect(bundle.locations).toEqual({
      status: 'mapped',
      items: [
        {
          file: 'src/server/routes.ts',
          line: 12,
          column: 5,
          source: 'server',
          evidenceId: seeded.evidence.stack,
        },
      ],
    });
    expect(finding?.critic).toMatchObject({
      droppedObservations: 0,
      confidence: { original: 0.8, adjustments: ['files: one dropped'] },
    });
    expect(bundle.evidence.map((e) => [e.kind, e.storage, e.name, e.available])).toEqual([
      ['screenshot', 'file', 'home-loads/screenshot.jpg', true],
      ['console', 'file', 'home-loads/console.json', true],
      ['aria_snapshot', 'file', 'home-loads/aria.yaml', true],
      ['stack', 'inline', null, true],
    ]);
    expect(bundle.evidence[0]?.bytes).toBe(JPEG.length);
    expect(bundle.screenshotEvidenceId).toBe(seeded.evidence.screenshot);
    expectClean(wire.join('\n'));
  });

  it('reports location unknown without a mapped stack and null for an unknown result', async () => {
    const bundle = (await call('engine.bundle.get', { resultId: seeded.results.search2 })) as {
      locations: unknown;
      findings: { source: string; critic: unknown }[];
      failingStep: unknown;
    };
    expect(bundle.locations).toEqual({ status: 'unknown' });
    expect(bundle.findings).toEqual([expect.objectContaining({ source: 'runner', critic: null })]);
    expect(bundle.failingStep).toBeNull();
    await expect(call('engine.bundle.get', { resultId: 'nope' })).resolves.toBeNull();
  });

  it('reads the locations and critic report that failure analysis stores', async () => {
    const workspace = await createWorkspace();
    const files = new Map<string, string>();
    const app = await startServer((req, res) => {
      const body = files.get((req.url ?? '').split('?')[0] ?? '');
      res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/javascript' });
      res.end(body ?? '');
    });
    try {
      // A served bundle whose inline map points at a workspace source (browser mapping) ...
      workspace.write('src/app.ts', APP_TS);
      const compiled = compileTs(APP_TS);
      const map = { ...compiled.map, sources: ['webpack://app/./src/app.ts'] };
      files.set(
        '/assets/app.js',
        `${compiled.js}//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n`,
      );
      const throwAt = positionOf(compiled.js, 'new Error');
      // ... and a service that logs the stack of a 500 (server mapping).
      workspace.write(
        'server.ts',
        [
          "import express from 'express';",
          'export function buildReport(): never {',
          "  throw new Error('report generation failed');",
          '}',
          '',
        ].join('\n'),
      );
      const at = Date.now();
      const services = [
        {
          name: 'web',
          origins: [app.origin],
          lines: [
            'GET /api/report failed',
            'Error: report generation failed',
            `    at buildReport (${join(workspace.root, 'server.ts')}:3:9)`,
          ].map((line, index) => ({ line, at: at + 12 + index, stream: 'stderr' as const })),
        },
      ];

      seeded.runStore.createRun({
        id: 'run-analyzed',
        projectId: seeded.projectId,
        target: { kind: 'managed', projectPath: PROJECT_PATH },
        mode: 'quick',
        startedAt: 1_800_000_700_000,
      });
      const failedAt = (slug: string, extra: Partial<SpecResult>): AnalysisCandidate => {
        const spec = makeSpec(slug);
        const revision = seeded.runStore.recordSpec(seeded.projectId, spec, 'run-analyzed', at);
        const history: ActionHistoryEntry[] = [
          {
            t: at,
            phase: 'before',
            stepIndex: 1,
            action: 'fill',
            target: 'Email',
            ok: null,
            durationMs: null,
          },
          {
            t: at + 20,
            phase: 'after',
            stepIndex: 1,
            action: 'fill',
            target: 'Email',
            ok: false,
            durationMs: 20,
          },
        ];
        const specResult: SpecResult = {
          ...fakeResult(slug, 'failed', 'step failed'),
          failedStepIndex: 1,
          actionHistory: history,
          ...extra,
        };
        const resultId = seeded.store.recordResult('run-analyzed', revision, {
          status: 'failed',
          durationMs: 20,
          failedStepIndex: 1,
          errorMessage: specResult.errorMessage,
          actionHistory: history,
        }).resultId;
        const stored = specResult.pageErrors.map((error) => ({
          kind: 'page_error' as const,
          pathOrJson: JSON.stringify(error),
        }));
        const ids = seeded.runStore.insertEvidence('run-analyzed', 'result', resultId, stored);
        return {
          resultId,
          spec,
          result: {
            ...specResult,
            status: 'failed',
            attempts: 1,
            attemptResults: [specResult],
            runnerFinding: null,
          },
          evidence: ids.map((id) => ({ id, kind: 'page_error' as const, path: '' })),
          target: `${app.origin}/`,
          urlPath: '/',
        };
      };
      const browser = failedAt('widget-renders', {
        errorMessage: 'Error: exploded 4',
        pageErrors: [
          {
            t: at + 10,
            message: 'exploded 4',
            stack: `Error: exploded 4\n    at explode (${app.origin}/assets/app.js:${String(throwAt.line)}:${String(throwAt.column)})`,
          },
        ],
      });
      const server = failedAt('report-loads', {
        errorMessage: `server error: GET ${app.origin}/api/report -> 500 on /report`,
        httpErrors: [
          {
            t: at + 10,
            url: `${app.origin}/api/report`,
            method: 'GET',
            status: 500,
            resourceType: 'fetch',
            fromOriginSet: true,
            bodyPreview: 'Internal Server Error',
          },
        ],
      });

      const draft: FindingDraft = {
        title: 'Report generation throws',
        severity: 'high',
        confidence: 0.8,
        category: 'backend',
        observations: [{ text: 'The response was a 500.', evidenceIds: ['net#1'] }],
        hypothesis: 'The report builder throws on every request.',
        affectedFiles: ['server.ts', 'missing.ts'],
        recommendation: 'Return a report instead of throwing.',
        patch: [
          '--- a/server.ts',
          '+++ b/server.ts',
          '@@ -3,1 +3,1 @@',
          "-  throw new Error('report generation failed');",
          "+  throw new Error('report generation failed: no data');",
          '',
        ].join('\n'),
        reproductionSteps: ['Open /report'],
      };
      const origins = new OriginSet([app.origin]);
      const analysis = new FailureAnalysis({
        runId: 'run-analyzed',
        redactor: () => createRedactor({}),
        log: () => undefined,
        insertEvidence: (resultId, items) =>
          seeded.runStore.insertEvidence('run-analyzed', 'result', resultId, items),
        report: (finding) => {
          seeded.runStore.insertFinding(finding);
        },
        analyze: (input) =>
          Promise.resolve(
            input.group.representative.resultId === server.resultId
              ? { source: 'llm', draft, failure: null, calls: [], evidenceIds: [] }
              : null,
          ),
        analysisAvailability: () => Promise.resolve('ready'),
        services: () => services,
        paths: workspace.policy,
        origins,
        loopbackOnly: true,
        frameworks: [],
      });
      await analysis.run([browser, server], new AbortController().signal, 60_000);

      interface Located {
        locations: { status: string; items?: Record<string, unknown>[] };
        findings: { critic: Record<string, unknown> | null }[];
      }
      const serverBundle = (await call('engine.bundle.get', {
        resultId: server.resultId,
      })) as Located;
      const stackRow = seeded.db.sqlite
        .prepare("select id from evidence where owner_id = ? and kind = 'stack'")
        .get(server.resultId) as { id: string } | undefined;
      expect(stackRow).toBeDefined();
      expect(serverBundle.locations).toEqual({
        status: 'mapped',
        items: [
          { file: 'server.ts', line: 3, column: 9, source: 'server', evidenceId: stackRow?.id },
        ],
      });
      expect(serverBundle.findings).toHaveLength(1);
      expect(serverBundle.findings[0]?.critic).toMatchObject({
        files: [{ file: 'server.ts', status: 'applies', hunks: 1 }],
        droppedFiles: 1,
        confidence: { original: 0.8 },
      });

      const browserBundle = (await call('engine.bundle.get', {
        resultId: browser.resultId,
      })) as Located;
      expect(browserBundle.locations).toEqual({
        status: 'mapped',
        items: [
          expect.objectContaining({
            file: 'src/app.ts',
            line: positionOf(APP_TS, 'new Error').line,
            source: 'browser',
            evidenceId: browser.evidence[0]?.id,
          }),
        ],
      });
      expectClean(wire.join('\n'));
    } finally {
      await app.close();
      workspace.cleanup();
    }
  });

  it('does not show a rejected patch, only the reason', async () => {
    seeded.db.sqlite
      .prepare(
        "update findings set patch_status = 'rejected', critic_json = ? where id = 'finding-llm'",
      )
      .run(JSON.stringify({ patch: { status: 'rejected', reason: 'create', files: [] } }));
    const bundle = (await call('engine.bundle.get', { resultId: seeded.results.home2 })) as {
      findings: { patch: string | null; hasPatch: boolean; critic: { patchReason: string } }[];
    };
    expect(bundle.findings[0]).toMatchObject({
      patch: null,
      hasPatch: false,
      critic: { patchReason: 'create' },
    });
  });
});

describe('engine.evidence.read', () => {
  it('returns a screenshot as base64 and text redacted', async () => {
    const image = (await call('engine.evidence.read', {
      runId: seeded.run2,
      evidenceId: seeded.evidence.screenshot,
    })) as { ok: true; content: { type: string; mimeType: string; base64: string } };
    expect(image.content).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    expect(Buffer.from(image.content.base64, 'base64').equals(JPEG)).toBe(true);

    const text = (await call('engine.evidence.read', {
      runId: seeded.run2,
      evidenceId: seeded.evidence.console,
    })) as { ok: true; content: { type: string; text: string; truncated: boolean } };
    expect(text.content.type).toBe('text');
    expect(text.content.text).toContain('TypeError: boom');
    expect(text.content.text).toContain('leaked');
    expect(text.content.truncated).toBe(false);

    const stack = (await call('engine.evidence.read', {
      runId: seeded.run2,
      evidenceId: seeded.evidence.stack,
    })) as { ok: true; content: { text: string } };
    expect(JSON.parse(stack.content.text)).toMatchObject({ file: 'src/server/routes.ts' });
    expectClean(wire.join('\n'));
  });

  it('caps text after redaction and refuses screenshots over 2 MiB', async () => {
    const writer = (await EvidenceWriter.open(seeded.dataDir)).scope('runs', seeded.run2);
    const bigText = await writer.write(
      ['home-loads', 'big.json'],
      `${PATTERN_SECRET} ${'x'.repeat(EVIDENCE_TEXT_MAX_CHARS + 10)}`,
    );
    const bigImage = await writer.write(
      ['home-loads', 'big.jpg'],
      Buffer.concat([JPEG, Buffer.alloc(EVIDENCE_IMAGE_MAX_BYTES)]),
    );
    const [textId, imageId] = seeded.runStore.insertEvidence(
      seeded.run2,
      'result',
      seeded.results.home2,
      [
        { kind: 'console', pathOrJson: bigText },
        { kind: 'screenshot', pathOrJson: bigImage },
      ],
    );
    const text = (await call('engine.evidence.read', {
      runId: seeded.run2,
      evidenceId: textId,
    })) as {
      content: { text: string; truncated: boolean; bytes: number };
    };
    expect(text.content.truncated).toBe(true);
    expect(text.content.text.length).toBe(EVIDENCE_TEXT_MAX_CHARS);
    expect(text.content.text.startsWith('[REDACTED')).toBe(true);
    await expect(
      call('engine.evidence.read', { runId: seeded.run2, evidenceId: imageId }),
    ).resolves.toMatchObject({ ok: false, code: 'too_large' });
    expectClean(wire.join('\n'));
  });

  it.each(['../../etc/passwd', '..', 'a/b', 'a\\b', 'C:x', '%2e%2e', '.hidden', ''])(
    'refuses the evidence id %j at the protocol boundary',
    async (evidenceId) => {
      // A readable inline row stored under exactly this id: only the id guard keeps it out.
      seeded.db.sqlite
        .prepare(
          `insert into evidence (id, run_id, owner_kind, owner_id, kind, path_or_json)
           values (?, ?, 'result', ?, 'console', ?)`,
        )
        .run(evidenceId, seeded.run2, seeded.results.home2, JSON.stringify({ lines: ['stored'] }));
      expect(
        seeded.db.sqlite
          .prepare('select count(*) as n from evidence where run_id = ? and id = ?')
          .get(seeded.run2, evidenceId),
      ).toEqual({ n: 1 });
      await expect(
        call('engine.evidence.read', { runId: seeded.run2, evidenceId }),
      ).rejects.toThrow(/Invalid params/);
      await expect(
        call('engine.evidence.read', { runId: `../${seeded.run2}`, evidenceId: 'x' }),
      ).rejects.toThrow(/Invalid params/);
      // Called directly, the handler refuses it too.
      await expect(
        handlers['engine.evidence.read']({ runId: seeded.run2, evidenceId }),
      ).resolves.toMatchObject({ ok: false, code: 'not_found' });
    },
  );

  it('reads evidence only through its own run', async () => {
    await expect(
      call('engine.evidence.read', { runId: seeded.run1, evidenceId: seeded.evidence.console }),
    ).resolves.toMatchObject({ ok: false, code: 'not_found' });
  });

  it('refuses stored paths outside the run folder, with traversal or through a link', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'verdict-outside-'));
    try {
      const secretFile = join(outside, 'secret.txt');
      writeFileSync(secretFile, `outside ${PATTERN_SECRET}`);
      writeFileSync(join(seeded.dataDir, 'root.txt'), 'data dir root');
      mkdirSync(join(seeded.dataDir, 'runs', seeded.run1), { recursive: true });
      writeFileSync(join(seeded.dataDir, 'runs', seeded.run1, 'other.txt'), 'other run');
      const runDir = join(seeded.dataDir, 'runs', seeded.run2);
      symlinkSync(outside, join(runDir, 'linked'), 'junction');
      const stored = [
        secretFile,
        join(seeded.dataDir, 'root.txt'),
        join(seeded.dataDir, 'runs', seeded.run1, 'other.txt'),
        `${runDir}/../${seeded.run1}/other.txt`,
        `runs/${seeded.run2}/../../root.txt`,
        join(runDir, 'linked', 'secret.txt'),
        join(runDir, 'missing.txt'),
        runDir,
      ];
      const ids = seeded.runStore.insertEvidence(
        seeded.run2,
        'result',
        seeded.results.home2,
        stored.map((pathOrJson) => ({ kind: 'console' as const, pathOrJson })),
      );
      for (const evidenceId of ids) {
        await expect(
          call('engine.evidence.read', { runId: seeded.run2, evidenceId }),
        ).resolves.toMatchObject({ ok: false, code: 'unavailable' });
      }
      const bundle = (await call('engine.bundle.get', { resultId: seeded.results.home2 })) as {
        evidence: { id: string; available: boolean; name: string | null; bytes: number | null }[];
      };
      const refused = bundle.evidence.filter((entry) => ids.includes(entry.id));
      expect(refused).toHaveLength(ids.length);
      expect(refused.every((entry) => !entry.available && entry.bytes === null)).toBe(true);
      expect(wire.join('\n')).not.toContain(basename(outside));
      expectClean(wire.join('\n'));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('cannot read file evidence without a data directory', async () => {
    const bare = createEngineHandlers({ db: seeded.db });
    await expect(
      bare['engine.evidence.read']({ runId: seeded.run2, evidenceId: seeded.evidence.console }),
    ).resolves.toMatchObject({ ok: false, code: 'unavailable' });
    await expect(
      bare['engine.evidence.read']({ runId: seeded.run2, evidenceId: seeded.evidence.stack }),
    ).resolves.toMatchObject({ ok: true, content: { type: 'text' } });
  });
});

describe('engine.heals.*', () => {
  interface HealList {
    heals: { healId: string; slug: string; stale: boolean; baseRevision: number | null }[];
  }

  it('lists a pending heal and approves it into a new revision; history keeps the old one', async () => {
    const { heals } = (await call('engine.heals.list', {
      projectId: seeded.projectId,
    })) as HealList;
    expect(heals).toEqual([
      expect.objectContaining({
        healId: `${seeded.specs.login}:${seeded.results.login2}`,
        slug: 'login-works',
        stale: false,
        baseRevision: 1,
        steps: [expect.objectContaining({ stepIndex: 2, matched: ['testId'] })],
      }),
    ]);
    const healId = heals[0]?.healId;
    await expect(call('engine.heals.approve', { healId })).resolves.toMatchObject({
      ok: true,
      specId: seeded.specs.login,
      revision: 2,
    });
    await expect(call('engine.heals.list', { projectId: seeded.projectId })).resolves.toEqual({
      heals: [],
    });
    await expect(call('engine.heals.approve', { healId })).resolves.toMatchObject({
      ok: false,
      code: 'not_found',
    });
    // The earlier run still shows the revision it executed.
    const detail = (await call('engine.runs.get', { runId: seeded.run2 })) as {
      results: { slug: string; revision: number; currentRevision: boolean; healPending: boolean }[];
    };
    expect(detail.results.find((r) => r.slug === 'login-works')).toMatchObject({
      revision: 1,
      currentRevision: false,
      healPending: false,
    });
  });

  it('rejects a heal and keeps the revision', async () => {
    const { heals } = (await call('engine.heals.list', {
      projectId: seeded.projectId,
    })) as HealList;
    await expect(call('engine.heals.reject', { healId: heals[0]?.healId })).resolves.toEqual({
      ok: true,
      specId: seeded.specs.login,
      revisionId: null,
      revision: null,
    });
    expect(seeded.store.spec(seeded.specs.login).currentRevisionId).toBe(seeded.revisions.login1);
    expect(seeded.store.pendingHeal(seeded.specs.login)).toBeNull();
  });

  it('returns a typed stale_heal error for a heal made on an older revision', async () => {
    // The spec is edited while a run still executes its first revision and reports a heal.
    seeded.store.newRevision(
      seeded.specs.login,
      makeSpec('login-works', [{ action: 'goto', path: '/sign-in' }]),
      'edit',
    );
    seeded.runStore.createRun({
      id: 'run-3',
      projectId: seeded.projectId,
      target: { kind: 'managed', projectPath: PROJECT_PATH },
      mode: 'quick',
      startedAt: 1_800_000_500_000,
    });
    const recorded = seeded.store.recordResult(
      'run-3',
      seeded.revisions.login1,
      result('passed', { healedSteps: [healedClick] }),
    );
    expect(recorded.heal?.kind).toBe('pending');
    const { heals } = (await call('engine.heals.list', {
      projectId: seeded.projectId,
    })) as HealList;
    expect(heals).toEqual([expect.objectContaining({ stale: true, baseRevision: 1 })]);
    await expect(call('engine.heals.approve', { healId: heals[0]?.healId })).resolves.toMatchObject(
      { ok: false, code: 'stale_heal' },
    );
    // A heal id of a heal that was replaced is stale too.
    await expect(
      call('engine.heals.approve', { healId: `${seeded.specs.login}:${seeded.results.login2}` }),
    ).resolves.toMatchObject({ ok: false, code: 'stale_heal' });
    await expect(call('engine.heals.reject', { healId: heals[0]?.healId })).resolves.toMatchObject({
      ok: true,
    });
  });

  it.each(['approve', 'reject'] as const)(
    'does not %s a heal that was replaced after it was looked up',
    async (decision) => {
      const healId = `${seeded.specs.login}:${seeded.results.login2}`;
      // Another connection replaces the proposal on the same base revision between the lookup
      // and the decision.
      let newer = '';
      const replace = (): void => {
        seeded.runStore.createRun({
          id: 'run-race',
          projectId: seeded.projectId,
          target: { kind: 'managed', projectPath: PROJECT_PATH },
          mode: 'quick',
          startedAt: 1_800_000_600_000,
        });
        newer = seeded.store.recordResult(
          'run-race',
          seeded.revisions.login1,
          result('passed', {
            healedSteps: [{ ...healedClick, newLocator: { by: 'testid', id: 'unreviewed' } }],
          }),
        ).resultId;
      };
      const method = decision === 'approve' ? 'approveHeal' : 'rejectHeal';
      const original = Object.getOwnPropertyDescriptor(SpecStore.prototype, method)?.value as (
        this: SpecStore,
        ...args: unknown[]
      ) => unknown;
      const spy = vi.spyOn(SpecStore.prototype, method).mockImplementationOnce(function (
        this: SpecStore,
        ...args: unknown[]
      ) {
        replace();
        return original.apply(this, args) as never;
      });
      try {
        await expect(call(`engine.heals.${decision}`, { healId })).resolves.toMatchObject({
          ok: false,
          code: 'stale_heal',
        });
      } finally {
        spy.mockRestore();
      }
      expect(seeded.store.spec(seeded.specs.login).currentRevisionId).toBe(seeded.revisions.login1);
      expect(seeded.store.pendingHeal(seeded.specs.login)?.resultId).toBe(newer);
    },
  );

  it('refuses malformed heal ids', async () => {
    await expect(call('engine.heals.approve', { healId: '../x:y' })).rejects.toThrow(
      /Invalid params/,
    );
    await expect(
      call('engine.heals.approve', { healId: 'unknown-spec:unknown-result' }),
    ).resolves.toMatchObject({ ok: false, code: 'not_found' });
  });
});

describe('engine.runs.diff / engine.runs.export', () => {
  it('diffs two runs into fixed, new failures and newly flaky', async () => {
    const result = (await call('engine.runs.diff', {
      before: seeded.run1,
      after: seeded.run2,
    })) as {
      ok: true;
      diff: Record<'fixed' | 'newFailures' | 'stillFailing' | 'newlyFlaky', { slug: string }[]>;
    };
    expect(result.ok).toBe(true);
    expect(result.diff.fixed.map((e) => e.slug)).toEqual(['cart-works']);
    expect(result.diff.newFailures.map((e) => e.slug)).toEqual(['home-loads']);
    expect(result.diff.stillFailing).toEqual([]);
    expect(result.diff.newlyFlaky.map((e) => e.slug)).toEqual(['search-works']);
    await expect(
      call('engine.runs.diff', { before: seeded.run1, after: 'missing' }),
    ).resolves.toMatchObject({ ok: false, code: 'not_found' });
    await expect(
      call('engine.runs.diff', { before: seeded.run1, after: seeded.otherRun }),
    ).resolves.toMatchObject({ ok: false, code: 'different_projects' });
  });

  it('exports a redacted run whose runner finding round-trips', async () => {
    const document = (await call('engine.runs.export', { runId: seeded.run2 })) as RunExport;
    expect(document).toMatchObject({
      format: 'verdict.run',
      version: 1,
      exportedAt: 1_900_000_000_000,
      engineVersion: '9.9.9',
      run: { id: seeded.run2, project: { name: 'shop' }, target: { kind: 'managed', url: null } },
    });
    expect(document.pages[0]?.screenshot).toBe('pages/home.jpg');
    expect(document.results).toHaveLength(4);
    expect(document.specs.map((spec) => spec.slug)).toEqual([
      'cart-works',
      'home-loads',
      'login-works',
      'search-works',
    ]);
    const stored = seeded.db.db
      .select()
      .from(findings)
      .all()
      .map((row) => findingMapper.fromRow(row))
      .find((finding) => finding.id === seeded.findings.runner);
    const exported = document.findings.find((finding) => finding.id === seeded.findings.runner);
    expect(FindingSchema.parse({ ...exported, runId: seeded.run2 })).toEqual(stored);
    expect(document.evidence.find((e) => e.kind === 'stack')?.inline).toMatchObject({
      file: 'src/server/routes.ts',
    });
    await expect(call('engine.runs.export', { runId: 'missing' })).resolves.toBeNull();
    expectClean(wire.join('\n'));
  });
});
