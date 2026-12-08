import { describe, expect, it } from 'vitest';
import {
  BrowserInstallResultSchema,
  ConsentHistoryEntrySchema,
  contract,
  PROVISIONING_PROGRESS_METHOD,
  ProvisioningProgressParamsSchema,
  ProvisioningStatusSchema,
  ReportShareResultSchema,
  RunExportSchema,
  SharedReportSchema,
  ShellReportShareResultSchema,
} from '@verdict/shared';
import { getEngineMethods } from '../scripts/gen-engine-methods.js';

const entry = {
  id: 'h-1',
  at: 1_800_000_000_000,
  kind: 'workspace_trust',
  decision: 'granted',
  path: 'C:/work/shop',
  origin: null,
  action: null,
  runId: null,
} as const;

describe('trust and consent history contract', () => {
  it('lists newest first with a bounded page and an optional kind filter', () => {
    const list = contract['engine.consentHistory.list'];
    expect(list.exposure).toBe('renderer');
    expect(list.params.parse({})).toEqual({ limit: 50 });
    expect(list.params.parse({ kind: 'cloud_consent', limit: 200 })).toEqual({
      kind: 'cloud_consent',
      limit: 200,
    });
    expect(list.params.safeParse({ limit: 201 }).success).toBe(false);
    expect(list.params.safeParse({ kind: 'admin' }).success).toBe(false);
    expect(list.params.safeParse({ cursor: '1800000000000:h-1' }).success).toBe(true);
    expect(list.params.safeParse({ cursor: '1:../h' }).success).toBe(false);
    expect(list.result.safeParse({ entries: [entry], nextCursor: null }).success).toBe(true);
  });

  it('accepts every kind with its own decisions and target', () => {
    const valid = [
      entry,
      { ...entry, decision: 'revoked' },
      { ...entry, kind: 'cloud_consent', path: null, origin: 'https://api.example.com' },
      { ...entry, kind: 'audit_consent', origin: 'https://registry.npmjs.org' },
      { ...entry, kind: 'mcp_approval', action: 'managed_launch', runId: 'run-1' },
      { ...entry, kind: 'mcp_approval', decision: 'declined', action: 'deep_run' },
      {
        ...entry,
        kind: 'probe_authorisation',
        path: null,
        origin: 'http://localhost:3000',
        runId: 'run-1',
      },
    ];
    for (const value of valid)
      expect(ConsentHistoryEntrySchema.safeParse(value).success).toBe(true);
  });

  it('refuses entries without a target or with a decision their kind cannot have', () => {
    const invalid = [
      { ...entry, path: null },
      { ...entry, decision: 'declined' },
      { ...entry, kind: 'probe_authorisation', decision: 'revoked', origin: 'http://localhost' },
      { ...entry, kind: 'mcp_approval' },
      { ...entry, action: 'deep_run' },
      { ...entry, id: '../x' },
    ];
    for (const value of invalid) {
      expect(ConsentHistoryEntrySchema.safeParse(value).success).toBe(false);
    }
  });
});

const exportDocument = {
  format: 'verdict.run',
  version: 1,
  exportedAt: 1,
  engineVersion: '0.1.0',
  run: {
    id: 'run-1',
    project: null,
    target: { kind: 'attach', url: 'http://localhost:3000' },
    origins: ['http://localhost:3000'],
    mode: 'quick',
    status: 'completed',
    phase: 'done',
    startedAt: 1,
    finishedAt: 2,
    partial: false,
    score: null,
    metrics: {},
  },
  pages: [
    {
      id: 'p1',
      url: 'http://localhost:3000/',
      documentStatus: 200,
      pageErrors: 0,
      consoleErrors: 0,
      httpErrorResponses: 0,
      transportFailures: 0,
      axeStatus: 'ok',
      axeViolations: [],
      lcpMs: null,
      cls: null,
      ttfbMs: null,
      screenshot: 'pages/p1.png',
    },
  ],
  specs: [],
  results: [],
  findings: [],
  evidence: [
    { id: 'e1', ownerKind: 'page', ownerId: 'p1', kind: 'console', name: null, inline: 'x' },
  ],
};

describe('report share contract', () => {
  it('builds on the run export without evidence or screenshot names', () => {
    expect(RunExportSchema.safeParse(exportDocument).success).toBe(true);
    const page = exportDocument.pages[0];
    const pageWithoutScreenshot = Object.fromEntries(
      Object.entries(page ?? {}).filter(([key]) => key !== 'screenshot'),
    );
    const report = {
      format: 'verdict.report',
      version: 1,
      sharedAt: 3,
      engineVersion: exportDocument.engineVersion,
      run: exportDocument.run,
      pages: [pageWithoutScreenshot],
      specs: [],
      results: [],
      findings: [],
    };
    expect(SharedReportSchema.safeParse(report).success).toBe(true);
    expect(SharedReportSchema.safeParse({ ...report, evidence: [] }).success).toBe(false);
    expect(SharedReportSchema.safeParse({ ...report, pages: [page] }).success).toBe(false);
    expect(SharedReportSchema.safeParse({ ...report, format: 'verdict.run' }).success).toBe(false);
  });

  it('takes a run id and a destination folder and returns both files', () => {
    const share = contract['engine.runs.share'];
    // Engine-only: the renderer cannot name a destination folder.
    expect(share.exposure).toBe('internal');
    expect(share.params.safeParse({ runId: 'run-1', destination: 'C:/out' }).success).toBe(true);
    expect(share.params.safeParse({ runId: '../run', destination: 'C:/out' }).success).toBe(false);
    expect(share.params.safeParse({ runId: 'run-1', destination: '' }).success).toBe(false);
    const files = [
      { name: 'report.html', path: 'C:/out/verdict-report-run-1/report.html', bytes: 10 },
      { name: 'report.json', path: 'C:/out/verdict-report-run-1/report.json', bytes: 20 },
    ];
    const directory = 'C:/out/verdict-report-run-1';
    expect(ReportShareResultSchema.safeParse({ ok: true, directory, files }).success).toBe(true);
    const evidenceFile = { name: 'page.png', path: 'C:/out/x/page.png', bytes: 1 };
    expect(
      ReportShareResultSchema.safeParse({ ok: true, directory, files: [evidenceFile, files[0]] })
        .success,
    ).toBe(false);
    expect(
      ReportShareResultSchema.safeParse({ ok: false, code: 'not_found', message: 'no run' })
        .success,
    ).toBe(true);
  });

  it('lets the renderer share only through the shell, which chooses the folder', () => {
    const share = contract['shell.runs.share'];
    expect(share.exposure).toBe('shell-local');
    expect(share.params.safeParse({ runId: 'run-1' }).success).toBe(true);
    expect(share.params.safeParse({ runId: 'run-1', chooseFolder: true }).success).toBe(true);
    expect(share.params.safeParse({ runId: 'run-1', destination: 'C:/out' }).success).toBe(false);
    expect(share.params.safeParse({ runId: '../run' }).success).toBe(false);
    expect(share.params.safeParse({ runId: 'run-1', chooseFolder: 'yes' }).success).toBe(false);
    const files = [
      { name: 'report.html', path: 'C:/out/verdict-report-run-1/report.html', bytes: 10 },
      { name: 'report.json', path: 'C:/out/verdict-report-run-1/report.json', bytes: 20 },
    ];
    const directory = 'C:/out/verdict-report-run-1';
    expect(
      ShellReportShareResultSchema.safeParse({ ok: true, directory, files, folder: 'C:/out' })
        .success,
    ).toBe(true);
    expect(ShellReportShareResultSchema.safeParse({ ok: true, directory, files }).success).toBe(
      false,
    );
    expect(
      ShellReportShareResultSchema.safeParse({
        ok: false,
        code: 'cancelled',
        message: 'No folder was chosen.',
        folder: null,
      }).success,
    ).toBe(true);
    const folder = contract['shell.runs.shareFolder'];
    expect(folder.exposure).toBe('shell-local');
    expect(folder.params.safeParse({}).success).toBe(true);
    expect(folder.params.safeParse({ folder: 'C:/out' }).success).toBe(false);
    expect(folder.result.safeParse({ folder: null }).success).toBe(true);
  });
});

describe('provisioning contract', () => {
  const status = {
    tools: [
      { name: 'node', found: true, path: 'C:/Program Files/nodejs/node.exe', version: '22.11.0' },
      { name: 'npm', found: true, path: 'C:/Program Files/nodejs/npm.cmd', version: null },
      { name: 'pnpm', found: false },
      { name: 'yarn', found: false },
      { name: 'bun', found: false },
    ],
    browser: {
      state: 'missing',
      location: 'app_data',
      expectedVersion: '140.0.0.0',
      installedVersion: null,
      downloadId: null,
    },
    managedLaunch: true,
    checkedAt: 1,
  };

  it('describes tools, the browser and whether managed launch is possible', () => {
    expect(ProvisioningStatusSchema.safeParse(status).success).toBe(true);
    expect(contract['engine.provisioning.status'].result.safeParse(status).success).toBe(true);
    const missingWithPath = { ...status, tools: [{ name: 'node', found: false, path: 'x' }] };
    expect(ProvisioningStatusSchema.parse(missingWithPath).tools[0]).toEqual({
      name: 'node',
      found: false,
    });
    expect(
      ProvisioningStatusSchema.safeParse({ ...status, tools: [{ name: 'deno', found: false }] })
        .success,
    ).toBe(false);
  });

  it('starts and cancels the browser download', () => {
    const install = contract['engine.provisioning.browser.install'];
    const cancel = contract['engine.provisioning.browser.cancel'];
    expect(install.params.safeParse({}).success).toBe(true);
    expect(install.params.safeParse({ url: 'https://example.com' }).success).toBe(false);
    for (const value of [
      { ok: true, downloadId: 'd-1', alreadyInstalled: false },
      { ok: true, downloadId: null, alreadyInstalled: true },
      { ok: false, code: 'env_managed', message: 'PLAYWRIGHT_BROWSERS_PATH is set' },
    ]) {
      expect(BrowserInstallResultSchema.safeParse(value).success).toBe(true);
    }
    expect(cancel.params.safeParse({ downloadId: 'd-1' }).success).toBe(true);
    expect(cancel.result.safeParse({ cancelled: false }).success).toBe(true);
  });

  it('reports progress as its own notification', () => {
    expect(PROVISIONING_PROGRESS_METHOD).toBe('engine.provisioning.progress');
    const progress = { downloadId: 'd-1', phase: 'downloading', bytes: 10, total: 100 };
    expect(ProvisioningProgressParamsSchema.safeParse(progress).success).toBe(true);
    expect(ProvisioningProgressParamsSchema.safeParse({ ...progress, total: null }).success).toBe(
      true,
    );
    expect(ProvisioningProgressParamsSchema.safeParse({ ...progress, bytes: 101 }).success).toBe(
      false,
    );
    expect(ProvisioningProgressParamsSchema.safeParse({ ...progress, phase: 'x' }).success).toBe(
      false,
    );
  });

  it('refuses a managed run start without Node', () => {
    const refused = { ok: false, code: 'node_missing', message: 'Node.js was not found' };
    expect(contract['engine.run.start'].result.safeParse(refused).success).toBe(true);
    expect(contract['shell.run.startWithProbes'].result.safeParse(refused).success).toBe(true);
    expect(
      contract['shell.run.startWithProbes'].result.safeParse({ ...refused, code: 'not_confirmed' })
        .success,
    ).toBe(true);
  });

  it('puts the new methods on the renderer allowlist', () => {
    const names = getEngineMethods(contract).map((method) => method.name);
    for (const name of [
      'engine.consentHistory.list',
      'engine.provisioning.status',
      'engine.provisioning.browser.install',
      'engine.provisioning.browser.cancel',
      'shell.runs.share',
      'shell.runs.shareFolder',
    ]) {
      expect(names).toContain(name);
    }
    expect(names).not.toContain('engine.runs.share');
  });
});
