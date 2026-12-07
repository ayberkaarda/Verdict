// SCANNING in runs (SPEC §3.1, §4.7, §7): the background SAST walk and audit start after
// DISCOVERING, SCANNING follows ADAPTING, scanner findings are emitted and persisted with their
// verification, the summary and `runs.scanner_json` carry the scanner summary, the stored score
// can be rebuilt, SAST secret literals never reach events or rows, an app that did not start is
// still scanned, Quick never scans, and a deadline leaves the computed findings reported with the
// security sub-score n/a. The dependency audit is exercised with the real runner and a recording
// spawn: nothing is spawned without consent, after a registry change, in Quick, or for an
// untrusted attached folder.
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { RunEventSchema, type RunEvent, type RunSummary } from '@verdict/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbSettingsStore } from '../../src/ai/profiles/index.js';
import { computeStoredRunScore } from '../../src/analysis/index.js';
import type { CrawledPage } from '../../src/browser/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import { findings, runEvents, runs } from '../../src/db/schema.js';
import { redactBySchema } from '../../src/orchestrator/run-helpers.js';
import { RunOrchestrator, type RunStages } from '../../src/orchestrator/index.js';
import { createScannerStage } from '../../src/orchestrator/stages.js';
import { PathPolicy } from '../../src/policy/path-policy.js';
import {
  AuditConsentStore,
  parseAuditRegistryOrigin,
  SessionAuditConsents,
} from '../../src/scanner/audit/consent.js';
import { scanSecurityHeaders } from '../../src/scanner/headers.js';
import type {
  AuditSpawn,
  AuditStageInput,
  PlainScanCandidate,
  SastInput,
  SastResult,
  ScannerStage,
  SecretScanCandidate,
  SecurityHeaderSnapshot,
} from '../../src/scanner/types.js';
import { createRedactor } from '../../src/security/redactor.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import {
  collect,
  fakeBrowser,
  fakePage,
  fakeStages,
  makeDataDir,
  makeProject,
  memoryDb,
  phases,
} from './fakes.js';

const ORIGIN = 'http://localhost:3000';
const LOOKUP_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    ['path', 'pathext', 'systemroot', 'comspec', 'home', 'userprofile'].includes(
      name.toLowerCase(),
    ),
  ),
);
const SECRET = 'Qm7xT2vR9kL4pW8zN3bH5cJ6';

const NO_HEADERS: SecurityHeaderSnapshot = {
  contentSecurityPolicy: null,
  frameAncestors: false,
  xFrameOptions: null,
  xContentTypeOptions: null,
  strictTransportSecurity: null,
  referrerPolicy: null,
  accessControlAllowOrigin: null,
  accessControlAllowCredentials: null,
};

const SITE: readonly CrawledPage[] = [
  fakePage(`${ORIGIN}/`, { documentHeaders: NO_HEADERS }),
  fakePage(`${ORIGIN}/about`, { index: 1, depth: 1, documentHeaders: NO_HEADERS }),
];

const EVAL: PlainScanCandidate = {
  kind: 'sast',
  ruleId: 'code.eval-non-literal',
  target: 'src/run.js',
  severity: 'high',
  confidence: 0.7,
  verification: 'unverified',
  title: 'eval with a non-literal argument in src/run.js',
  hypothesis: 'A value that reaches eval runs as code.',
  recommendation: 'Do not evaluate dynamic code.',
  observations: [{ text: 'eval(input) on line 4', evidenceIds: ['source:src/run.js:4'] }],
  locations: [{ path: 'src/run.js', line: 4, column: 3 }],
};

/** A secret candidate whose text (wrongly) carries the literal: the redactor must catch it. */
const LEAK: SecretScanCandidate = {
  kind: 'secret',
  ruleId: 'secrets.high-entropy-literal',
  target: 'src/config.js',
  severity: 'high',
  confidence: 0.9,
  verification: 'deterministic',
  title: `Hard-coded secret ${SECRET} in src/config.js`,
  hypothesis: `The literal ${SECRET} is committed.`,
  recommendation: 'Move it to the environment.',
  observations: [{ text: `apiKey = ${SECRET} on line 2`, evidenceIds: ['source:src/config.js:2'] }],
  locations: [{ path: 'src/config.js', line: 2, column: 14 }],
  secret: {
    identifier: 'apiKey',
    length: SECRET.length,
    entropy: 4.4,
    charClasses: ['lower', 'upper', 'digit'],
    provider: null,
  },
};

interface FakeScanner {
  readonly stage: ScannerStage;
  readonly sastCalls: SastInput[];
  readonly auditCalls: AuditStageInput[];
}

function fakeScanner(
  sast: (input: SastInput) => Promise<SastResult> = (input) => {
    input.registerSecrets([SECRET]);
    return Promise.resolve({
      status: 'completed',
      filesScanned: 3,
      filesSkipped: 0,
      candidates: [EVAL, LEAK],
      aborted: false,
    });
  },
): FakeScanner {
  const sastCalls: SastInput[] = [];
  const auditCalls: AuditStageInput[] = [];
  return {
    sastCalls,
    auditCalls,
    stage: {
      sast: (input) => {
        sastCalls.push(input);
        return sast(input);
      },
      audit: (input) => {
        auditCalls.push(input);
        return Promise.resolve({
          status: 'not_run',
          reason: 'no_consent',
          advisories: [],
          candidates: [],
        });
      },
    },
  };
}

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(async () => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  await new WorkspaceTrustStore(db).grant(project.root);
});

afterEach(() => {
  db.close();
  project.cleanup();
  data.cleanup();
});

interface RunOptions {
  readonly mode?: 'quick' | 'standard' | 'deep';
  readonly scanner?: ScannerStage;
  readonly plan?: null;
  readonly target?: { kind: 'attach'; url: string; projectPath?: string };
  readonly totalMs?: number;
  readonly reportMs?: number;
}

async function run(options: RunOptions = {}): Promise<{ summary: RunSummary; events: RunEvent[] }> {
  const { stage: browser } = fakeBrowser({ pages: SITE });
  const base = fakeStages(browser, {}, options.plan === null ? null : undefined).stages;
  const stages: RunStages = {
    ...base,
    ...(options.scanner === undefined ? {} : { scanner: options.scanner }),
  };
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages,
    workers: 1,
    ...(options.totalMs === undefined ? {} : { totalMs: options.totalMs }),
    ...(options.reportMs === undefined ? {} : { phaseBudgets: { reportMs: options.reportMs } }),
  });
  const { events, listener } = collect();
  const handle = await orchestrator.start(
    {
      target: options.target ?? { kind: 'managed', projectPath: project.root },
      mode: options.mode ?? 'standard',
    },
    listener,
  );
  const summary = await handle.done;
  return { summary, events };
}

/** A loopback stand-in for a package registry that counts the requests it receives. */
async function startRegistry(): Promise<{
  origin: string;
  readonly requests: number;
  close: () => Promise<void>;
}> {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(500).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    get requests() {
      return requests;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

function storedScanner(runId: string): unknown {
  const row = db.db
    .select({ scanner: runs.scannerJson })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();
  return row?.scanner === null || row === undefined ? null : JSON.parse(row.scanner);
}

describe('RunOrchestrator: SCANNING', () => {
  it('scans after ADAPTING, reports security findings, persists them and the summary', async () => {
    const scanner = fakeScanner();
    const { summary, events } = await run({ scanner: scanner.stage });
    expect(summary.status).toBe('completed');
    const order = phases(events);
    const adapting = order.indexOf('adapting:skipped');
    const started = order.indexOf('scanning:started');
    const done = order.indexOf('scanning:done');
    expect(adapting).toBeGreaterThan(-1);
    expect(started).toBeGreaterThan(adapting);
    expect(done).toBeGreaterThan(started);
    expect(order.indexOf('reporting:started')).toBeGreaterThan(done);

    // The walk started in the background, right after discovery.
    expect(scanner.sastCalls).toHaveLength(1);
    expect(scanner.auditCalls[0]).toMatchObject({ mode: 'standard' });
    expect(scanner.auditCalls[0]?.paths?.root).toBe((await PathPolicy.create(project.root)).root);

    // Findings and the score update come inside SCANNING.
    const scanStart = events.findIndex(
      (event) => event.type === 'phase' && event.phase === 'scanning' && event.status === 'started',
    );
    const scanEnd = events.findIndex(
      (event) => event.type === 'phase' && event.phase === 'scanning' && event.status === 'done',
    );
    const security = events
      .map((event, index) => ({ event, index }))
      .filter(({ event }) => event.type === 'finding' && event.finding.category === 'security');
    expect(
      security.map(({ event }) => (event.type === 'finding' ? event.finding.ruleId : null)),
    ).toEqual(
      expect.arrayContaining([
        'headers.missing-csp',
        'secrets.high-entropy-literal',
        'code.eval-non-literal',
      ]),
    );
    for (const { index } of security) {
      expect(index).toBeGreaterThan(scanStart);
      expect(index).toBeLessThan(scanEnd);
    }
    const scoreUpdate = events.findIndex(
      (event, index) => index > scanStart && event.type === 'score_updated',
    );
    expect(scoreUpdate).toBeGreaterThan(scanStart);
    expect(scoreUpdate).toBeLessThan(scanEnd);

    // Header findings point at the stored page.
    const csp = security.find(
      ({ event }) => event.type === 'finding' && event.finding.ruleId === 'headers.missing-csp',
    )?.event;
    if (csp?.type !== 'finding') throw new Error('no csp finding');
    expect(csp.finding.target).toBe(`${ORIGIN}/`);
    expect(csp.finding.observations[0]?.evidenceIds[0]).toMatch(/^page:/);

    const rows = db.db.select().from(findings).where(eq(findings.runId, summary.runId)).all();
    const byRule = new Map(rows.map((row) => [row.ruleId, row]));
    expect(byRule.get('headers.missing-csp')).toMatchObject({
      source: 'scanner',
      category: 'security',
      verification: 'deterministic',
    });
    // No model in this run: the low-confidence candidate stays unverified.
    expect(byRule.get('code.eval-non-literal')).toMatchObject({ verification: 'unverified' });

    expect(summary.scanner).toMatchObject({
      status: 'completed',
      sast: { status: 'completed', filesScanned: 3, filesSkipped: 0 },
      headers: { status: 'completed' },
      verification: { confirmed: 0, rejected: 0, unverified: 1 },
      audit: { status: 'not_run', reason: 'no_consent' },
    });
    expect(storedScanner(summary.runId)).toEqual(summary.scanner);
    expect(
      summary.findings?.find((finding) => finding.ruleId === 'code.eval-non-literal'),
    ).toMatchObject({ verification: 'unverified', location: 'src/run.js:4:3' });
    expect(summary.score?.security).not.toBeNull();
    expect(summary.score?.security).toBeLessThan(1);
    // The stored score can be rebuilt from the rows (history reloads it this way).
    expect(computeStoredRunScore(db, summary.runId)).toEqual(summary.score);
  });

  it('never lets a SAST secret literal reach events or finding rows', async () => {
    const { summary } = await run({ scanner: fakeScanner().stage });
    const stored = db.db
      .select({ payload: runEvents.payloadJson })
      .from(runEvents)
      .where(eq(runEvents.runId, summary.runId))
      .all();
    expect(stored.length).toBeGreaterThan(0);
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    const rows = db.db.select().from(findings).where(eq(findings.runId, summary.runId)).all();
    expect(rows.some((row) => row.ruleId === 'secrets.high-entropy-literal')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it('preserves scanner scoring keys when dotenv literals collide with rules, routes and paths', async () => {
    const ruleId = EVAL.ruleId;
    const paths = [
      'config/keys/a.pem',
      'config/keys/b.pem',
      'src/private-a/index.js',
      'src/private-b/index.js',
      'src/private-a-suffix/index.js',
    ] as const;
    const headerCandidates = scanSecurityHeaders(SITE).candidates;
    const scanner = fakeScanner(() =>
      Promise.resolve({
        status: 'completed',
        filesScanned: paths.length,
        filesSkipped: 0,
        aborted: false,
        candidates: [
          // Feed known header candidates into the run to exercise event redaction of URLs.
          ...headerCandidates,
          ...paths.map((target): PlainScanCandidate => ({
            ...EVAL,
            target,
            severity: 'low',
            confidence: 1,
            verification: 'deterministic',
            title: `${ruleId} found at ${target}`,
            locations: [{ path: target, line: 1, column: 1 }],
          })),
        ],
      }),
    );
    const before = await run({ scanner: scanner.stage });
    writeFileSync(
      join(project.root, '.env'),
      [
        `A=${paths[0]}`,
        `B=${paths[1]}`,
        'C=private-a',
        'D=private-b',
        `APP_URL=${ORIGIN}`,
        'CSP=headers.missing-csp',
        `RULE=${ruleId}`,
        'PHASE=scanning',
      ].join('\n'),
    );
    const { summary, events } = await run({ scanner: scanner.stage });
    expect(phases(events)).toContain('scanning:done');
    expect(summary.score?.security).toBe(before.summary.score?.security);
    expect(summary.score?.breakdown?.security?.penalty).toBe(
      before.summary.score?.breakdown?.security?.penalty,
    );
    const rows = db.db.select().from(findings).where(eq(findings.runId, summary.runId)).all();
    const targets = rows.filter((row) => row.ruleId === ruleId).map((row) => row.target);
    // Every target holding a .env value is masked (whole path when the value spans segments,
    // the segment otherwise, also when the value is only part of it), yet all stay distinct.
    expect(new Set(targets).size).toBe(paths.length);
    expect(
      targets.filter((target) => /^\[REDACTED:[0-9a-f]{16}\]$/.test(target ?? '')),
    ).toHaveLength(2);
    expect(
      targets.filter((target) => /^src\/\[REDACTED:[0-9a-f]{16}\]\/index\.js$/.test(target ?? '')),
    ).toHaveLength(3);
    for (const target of targets) {
      for (const value of [paths[0], paths[1], 'private-a', 'private-b']) {
        expect(target).not.toContain(value);
      }
    }
    expect(rows.find((row) => row.ruleId === 'headers.missing-csp')?.target).toBe(`${ORIGIN}/`);
    const listed = summary.findings?.filter((finding) => finding.ruleId === ruleId);
    expect(new Set(listed?.map((finding) => finding.target))).toEqual(new Set(targets));
    expect(computeStoredRunScore(db, summary.runId)).toEqual(summary.score);

    const scannerEvent = events.find(
      (event) => event.type === 'finding' && event.finding.ruleId === ruleId,
    );
    if (scannerEvent?.type !== 'finding') throw new Error('scanner finding missing');
    expect(scannerEvent.finding.title).toContain('[REDACTED:dynamic]');
    const other: RunEvent = {
      ...scannerEvent,
      finding: { ...scannerEvent.finding, source: 'llm' },
    };
    // The exemption is for scanner findings only: the same keys elsewhere are still redacted.
    const redactor = createRedactor({
      dynamicSecrets: [ruleId, scannerEvent.finding.target ?? ruleId],
    });
    expect(redactBySchema(RunEventSchema, other, redactor)).toMatchObject({
      finding: { ruleId: '[REDACTED:dynamic]', target: '[REDACTED:dynamic]' },
    });
  });

  it('keeps security n/a for a workspace scan with zero covered code files despite header findings', async () => {
    const scanner = fakeScanner(() =>
      Promise.resolve({
        status: 'completed',
        filesScanned: 0,
        filesSkipped: 0,
        aborted: false,
        candidates: [],
      }),
    );
    const { summary } = await run({ scanner: scanner.stage });
    expect(summary.scanner).toMatchObject({ status: 'incomplete', sast: { status: 'incomplete' } });
    expect(summary.findings?.some((finding) => finding.ruleId === 'headers.missing-csp')).toBe(
      true,
    );
    expect(summary.score?.security).toBeNull();
  });

  it('still scans when the app did not start; the header rules are not run', async () => {
    const scanner = fakeScanner();
    const { summary, events } = await run({ scanner: scanner.stage, plan: null });
    expect(summary.partialReason).toBe('startup');
    expect(phases(events)).toEqual(expect.arrayContaining(['scanning:started', 'scanning:done']));
    expect(scanner.sastCalls).toHaveLength(1);
    expect(summary.scanner).toMatchObject({
      status: 'completed',
      sast: { status: 'completed' },
      headers: { status: 'not_run', reason: 'app_not_started' },
    });
    expect(summary.findings?.some((finding) => finding.ruleId === 'code.eval-non-literal')).toBe(
      true,
    );
    expect(storedScanner(summary.runId)).toEqual(summary.scanner);
  });

  it('Quick runs have no SCANNING phase and report the scanner not run', async () => {
    const scanner = fakeScanner();
    const { summary, events } = await run({ mode: 'quick', scanner: scanner.stage });
    expect(phases(events).some((phase) => phase.startsWith('scanning'))).toBe(false);
    expect(scanner.sastCalls).toHaveLength(0);
    expect(scanner.auditCalls).toHaveLength(0);
    expect(summary.scanner).toMatchObject({ status: 'not_run', reason: 'quick_mode' });
    expect(summary.findings?.some((finding) => finding.category === 'security')).toBe(false);
    expect(summary.score?.security).toBeNull();
    expect(storedScanner(summary.runId)).toEqual(summary.scanner);
  });

  it('a deadline during SCANNING reports the computed findings, incomplete, security n/a', async () => {
    // The walk ignores its signal and never returns; the deadline ends the run while SCANNING
    // still waits for it.
    const scanner = fakeScanner(() => new Promise<SastResult>(() => undefined));
    const { summary, events } = await run({
      scanner: scanner.stage,
      totalMs: 1_500,
      reportMs: 100,
    });
    expect(summary.partialReason).toBe('deadline');
    expect(phases(events)).toContain('scanning:started');
    expect(summary.scanner).toMatchObject({ status: 'incomplete', reason: 'deadline' });
    // The header rules had run before the wait: their findings are still reported.
    expect(summary.findings?.some((finding) => finding.ruleId === 'headers.missing-csp')).toBe(
      true,
    );
    expect(summary.score?.security).toBeNull();
    expect(storedScanner(summary.runId)).toEqual(summary.scanner);
  });

  it('runs without a scanner stage keep the Phase 4 behaviour', async () => {
    const { summary, events } = await run();
    expect(phases(events).some((phase) => phase.startsWith('scanning'))).toBe(false);
    expect(summary.scanner).toBeUndefined();
    expect(summary.score?.security).toBeNull();
    expect(storedScanner(summary.runId)).toBeNull();
  });
});

describe('RunOrchestrator: dependency audit spawn', () => {
  const NPM = parseAuditRegistryOrigin('https://registry.npmjs.org');

  /** The real audit runner with a recording spawn; SAST is a no-op. */
  function auditing(
    consents: ConstructorParameters<typeof SessionAuditConsents>[0] | AuditConsentStore,
  ): {
    stage: ScannerStage;
    spawned: { file: string; args: readonly string[] }[];
    home: string;
  } {
    const spawned: { file: string; args: readonly string[] }[] = [];
    const home = join(data.dir, 'home');
    const spawn: AuditSpawn = (file, args) => {
      spawned.push({ file, args });
      throw new Error('recorded');
    };
    const real = createScannerStage({
      auditConsents:
        consents instanceof AuditConsentStore ? consents : new SessionAuditConsents(consents),
      spawn,
      homeDir: home,
      // Only what finds the package manager: no registry variables from the test runner.
      env: LOOKUP_ENV,
    });
    return {
      stage: {
        ...real,
        sast: () =>
          Promise.resolve({
            status: 'completed',
            filesScanned: 0,
            filesSkipped: 0,
            candidates: [],
            aborted: false,
          }),
      },
      spawned,
      home,
    };
  }

  it('spawns nothing without a consent', async () => {
    const { stage, spawned } = auditing([]);
    const { summary } = await run({ scanner: stage });
    expect(spawned).toHaveLength(0);
    expect(summary.scanner?.audit).toMatchObject({ status: 'not_run', reason: 'no_consent' });
  });

  it('spawns nothing after the project registry changed since the consent', async () => {
    const store = new AuditConsentStore(new DbSettingsStore(db));
    const root = (await PathPolicy.create(project.root)).root;
    store.grant({ projectPath: root, registryOrigin: NPM, packageManager: 'pnpm' });
    writeFileSync(join(project.root, '.npmrc'), 'registry=https://registry.example.test/\n');
    const { stage, spawned } = auditing(store);
    const { summary } = await run({ scanner: stage });
    expect(spawned).toHaveLength(0);
    expect(summary.scanner?.audit).toMatchObject({ status: 'not_run', reason: 'registry_changed' });
  });

  it('sends no registry request when the registry moved to another origin after the consent', async () => {
    // Two local registries: the consented one and the one the project now points at. Neither
    // may receive anything, and no audit command is spawned.
    const consented = await startRegistry();
    const moved = await startRegistry();
    try {
      const store = new AuditConsentStore(new DbSettingsStore(db));
      const root = (await PathPolicy.create(project.root)).root;
      writeFileSync(join(project.root, '.npmrc'), `registry=${consented.origin}/\n`);
      store.grant({
        projectPath: root,
        registryOrigin: parseAuditRegistryOrigin(consented.origin),
        packageManager: 'pnpm',
      });
      writeFileSync(join(project.root, '.npmrc'), `registry=${moved.origin}/\n`);
      const { stage, spawned } = auditing(store);
      const { summary } = await run({ scanner: stage });
      expect(summary.scanner?.audit).toMatchObject({
        status: 'not_run',
        reason: 'registry_changed',
      });
      expect(spawned).toHaveLength(0);
      expect(consented.requests).toBe(0);
      expect(moved.requests).toBe(0);
    } finally {
      await Promise.all([consented.close(), moved.close()]);
    }
  });

  it('spawns nothing in Quick, even with a consent', async () => {
    const { stage, spawned } = auditing([NPM]);
    const { summary } = await run({ mode: 'quick', scanner: stage });
    expect(spawned).toHaveLength(0);
    expect(summary.scanner?.audit).toMatchObject({ status: 'not_run', reason: 'quick_mode' });
  });

  it('spawns nothing for an untrusted attached folder, even with a consent', async () => {
    const untrusted = makeProject();
    try {
      const { stage, spawned } = auditing([NPM]);
      const { summary } = await run({
        scanner: stage,
        target: { kind: 'attach', url: `${ORIGIN}/`, projectPath: untrusted.root },
      });
      expect(spawned).toHaveLength(0);
      expect(summary.scanner?.audit).toMatchObject({ status: 'not_run', reason: 'untrusted' });
    } finally {
      untrusted.cleanup();
    }
  });

  it('spawns `audit --json` exactly once with a consent for the resolved registry', async () => {
    const { stage, spawned } = auditing([NPM]);
    const { summary } = await run({ scanner: stage });
    expect(spawned).toHaveLength(1);
    expect(summary.scanner?.audit).toMatchObject({ status: 'failed', packageManager: 'pnpm' });
    const [call] = spawned;
    if (call === undefined) return;
    // The package manager found on PATH decides the launch form: a Windows `.cmd` shim runs
    // through cmd.exe with one serialised, verbatim command line; an executable gets the tokens.
    if (/^cmd\.exe$/i.test(basename(call.file))) {
      expect(call.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(call.args).toHaveLength(4);
      expect(call.args[3]).toMatch(/^""[^"]+\\pnpm\.cmd" audit --json"$/i);
    } else {
      expect(call.args.slice(-2)).toEqual(['audit', '--json']);
    }
  });
});
