// ScannerRun as a unit (SPEC §3.2, §4.7, §7): background SAST and audit, SCANNING with the header
// rules, LLM verification order and stop conditions, the secret hand-off to the redactor, and the
// summary for Quick, attach without a folder, an app that did not start, a scan budget that ran
// out and a run that ended before SCANNING finished.
import type { Finding, LogLevel } from '@verdict/shared';
import { describe, expect, it } from 'vitest';
import { PathPolicy } from '../../src/policy/path-policy.js';
import {
  MAX_SAST_SECRETS,
  MAX_SCAN_CANDIDATES,
  MAX_SECRET_LENGTH,
} from '../../src/scanner/limits.js';
import {
  ScannerRun,
  type ScannerRunHost,
  type ScannerVerifyInput,
} from '../../src/scanner/scanner-run.js';
import type {
  AuditOutcome,
  AuditStageInput,
  HeaderPageInput,
  PlainScanCandidate,
  SastInput,
  SastResult,
  ScanCandidate,
  SecretScanCandidate,
  ScannerStage,
  VerifyOutcome,
} from '../../src/scanner/types.js';
import { createRedactor, type Redactor } from '../../src/security/redactor.js';
import { makeProject } from './fakes.js';

const SECRET = 'Zq8vK2mR7tX4pL9wB3nH6cJ1';

function candidate(
  overrides: Partial<PlainScanCandidate> & Pick<PlainScanCandidate, 'ruleId'>,
): PlainScanCandidate {
  return {
    kind: 'sast',
    target: 'src/app.ts',
    severity: 'high',
    confidence: 0.7,
    verification: 'unverified',
    title: `${overrides.ruleId} in src/app.ts`,
    hypothesis: 'A user-controlled value reaches a dangerous sink.',
    recommendation: 'Validate the value.',
    observations: [{ text: 'line 3', evidenceIds: ['source:src/app.ts:3'] }],
    locations: [{ path: 'src/app.ts', line: 3, column: 5 }],
    ...overrides,
  };
}

/** A secret candidate whose producer (wrongly) put the literal in its text. */
function secretCandidate(): SecretScanCandidate {
  return {
    kind: 'secret',
    ruleId: 'secrets.high-entropy-literal',
    target: 'src/app.ts',
    severity: 'high',
    confidence: 0.6,
    verification: 'unverified',
    title: `secret ${SECRET} in src/app.ts`,
    hypothesis: 'A credential is committed.',
    recommendation: 'Move it to the environment.',
    observations: [{ text: `literal ${SECRET} on line 3`, evidenceIds: ['source:src/app.ts:3'] }],
    locations: [{ path: 'src/app.ts', line: 3, column: 5 }],
    secret: {
      identifier: 'apiKey',
      length: SECRET.length,
      entropy: 4.3,
      charClasses: ['lower', 'upper', 'digit'],
      provider: null,
    },
  };
}

function sastResult(candidates: readonly ScanCandidate[]): SastResult {
  return { status: 'completed', filesScanned: 4, filesSkipped: 1, candidates, aborted: false };
}

const HEADER_CANDIDATE: ScanCandidate = {
  kind: 'headers',
  ruleId: 'headers.missing-csp',
  target: 'http://localhost:3000/',
  severity: 'medium',
  confidence: 1,
  verification: 'deterministic',
  title: 'No Content-Security-Policy on http://localhost:3000',
  hypothesis: 'Without a CSP an injected script runs unhindered.',
  recommendation: 'Send a Content-Security-Policy header.',
  observations: [{ text: '/ has no CSP', evidenceIds: ['url:http://localhost:3000/'] }],
  locations: [],
};

interface Harness {
  readonly host: ScannerRunHost;
  readonly reported: { finding: Finding; location: string }[];
  /** `secrets` and `report:<ruleId>` in call order. */
  readonly order: string[];
  readonly verified: ScannerVerifyInput[];
  readonly logs: { level: LogLevel; text: string }[];
  readonly calls: { sast: number; audit: AuditStageInput[]; headers: number };
  readonly work: AbortController;
}

interface HarnessOptions {
  readonly enabled?: boolean;
  readonly sast?: (input: SastInput) => Promise<SastResult>;
  readonly audit?: (input: AuditStageInput) => Promise<AuditOutcome>;
  readonly headers?: readonly ScanCandidate[];
  readonly pagesChecked?: number;
  /** Calls the counter allows. */
  readonly calls?: number;
  readonly verdict?: (input: ScannerVerifyInput) => VerifyOutcome;
}

function harness(options: HarnessOptions = {}): Harness {
  const reported: Harness['reported'] = [];
  const order: string[] = [];
  const verified: ScannerVerifyInput[] = [];
  const logs: Harness['logs'] = [];
  const calls: Harness['calls'] = { sast: 0, audit: [], headers: 0 };
  const work = new AbortController();
  let secrets: string[] = [];
  let redactor: Redactor = createRedactor({ dynamicSecrets: [] });
  let left = options.calls ?? 10;
  const stage: ScannerStage = {
    sast: (input) => {
      calls.sast += 1;
      return options.sast?.(input) ?? Promise.resolve(sastResult([]));
    },
    audit: (input) => {
      calls.audit.push(input);
      return (
        options.audit?.(input) ??
        Promise.resolve({
          status: 'not_run',
          reason: 'no_consent',
          advisories: [],
          candidates: [],
        })
      );
    },
  };
  const host: ScannerRunHost = {
    runId: 'run-1',
    mode: 'standard',
    enabled: options.enabled ?? true,
    stage,
    trust: { isTrusted: () => true },
    work: work.signal,
    redactor: () => redactor,
    addSecrets: (values) => {
      order.push('secrets');
      secrets = [...secrets, ...values];
      redactor = createRedactor({ dynamicSecrets: secrets });
    },
    log: (level, text) => logs.push({ level, text }),
    report: (finding, location) => {
      order.push(`report:${finding.ruleId ?? ''}`);
      reported.push({ finding, location });
    },
    availability: () => Promise.resolve(left > 0 ? 'ready' : 'no_calls'),
    verify: (input) => {
      left -= 1;
      verified.push(input);
      return Promise.resolve(
        options.verdict?.(input) ?? {
          verdict: 'vulnerable',
          verification: 'llm_confirmed',
          confidence: 0.9,
          rationale: 'The value comes from the request body.',
          lines: [3],
          failure: null,
          calls: [],
        },
      );
    },
    pageIdFor: (url) => (url === 'http://localhost:3000/' ? 'page-1' : undefined),
    verifyContext: () => Promise.resolve({ text: 'context', truncated: false }),
    scanHeaders: () => {
      calls.headers += 1;
      return {
        status: 'completed',
        candidates: options.headers ?? [],
        pagesChecked: options.pagesChecked ?? 1,
      };
    },
  };
  return { host, reported, order, verified, logs, calls, work };
}

const PAGES: readonly HeaderPageInput[] = [{ url: 'http://localhost:3000/', status: 200 }];

async function folder(): Promise<{ paths: PathPolicy; cleanup: () => void }> {
  const project = makeProject();
  return { paths: await PathPolicy.create(project.root), cleanup: project.cleanup };
}

describe('ScannerRun', () => {
  it('reports deterministic findings, then verifies the most severe candidates while calls last', async () => {
    const { paths, cleanup } = await folder();
    try {
      const low = candidate({ ruleId: 'code.eval-non-literal', severity: 'high', confidence: 0.6 });
      const worst = candidate({
        ruleId: 'exec.child-process-non-literal',
        target: 'src/run.ts',
        severity: 'critical',
        confidence: 0.7,
      });
      const h = harness({
        sast: () => Promise.resolve(sastResult([low, worst])),
        headers: [HEADER_CANDIDATE],
        calls: 1,
      });
      const scanner = new ScannerRun(h.host);
      scanner.startBackground(paths);
      await scanner.scan({ pages: PAGES, appStarted: true, phaseMs: 5_000 });

      expect(h.order).toEqual([
        'report:headers.missing-csp',
        'report:exec.child-process-non-literal',
        'report:code.eval-non-literal',
      ]);
      expect(h.verified.map((input) => input.candidate.ruleId)).toEqual([
        'exec.child-process-non-literal',
      ]);
      expect(h.verified[0]?.phaseMs).toBe(5_000);
      const byRule = new Map(h.reported.map((entry) => [entry.finding.ruleId, entry]));
      const header = byRule.get('headers.missing-csp');
      expect(header?.finding).toMatchObject({
        source: 'scanner',
        category: 'security',
        verification: 'deterministic',
        target: 'http://localhost:3000/',
        pageId: null,
        resultId: null,
      });
      expect(header?.finding.observations[0]?.evidenceIds).toEqual(['page:page-1']);
      expect(header?.location).toBe('http://localhost:3000/');
      const confirmed = byRule.get('exec.child-process-non-literal');
      expect(confirmed?.finding).toMatchObject({ verification: 'llm_confirmed', confidence: 0.9 });
      expect(confirmed?.location).toBe('src/app.ts:3:5');
      expect(confirmed?.finding.observations.at(-1)?.text).toMatch(/^Verifier \(vulnerable\)/);
      expect(byRule.get('code.eval-non-literal')?.finding).toMatchObject({
        verification: 'unverified',
        confidence: 0.6,
      });
      expect(scanner.summary()).toEqual({
        status: 'completed',
        sast: { status: 'completed', filesScanned: 4, filesSkipped: 1 },
        headers: { status: 'completed' },
        verification: { confirmed: 1, rejected: 0, unverified: 1 },
        audit: { status: 'not_run', reason: 'no_consent' },
      });
    } finally {
      cleanup();
    }
  });

  it('adds the SAST secret values to the redactor before any finding is built', async () => {
    const { paths, cleanup } = await folder();
    try {
      const h = harness({
        sast: (input) => {
          input.registerSecrets([SECRET]);
          return Promise.resolve(sastResult([secretCandidate()]));
        },
      });
      const scanner = new ScannerRun(h.host);
      scanner.startBackground(paths);
      await scanner.scan({ pages: PAGES, appStarted: true, phaseMs: 5_000 });
      expect(h.order).toEqual(['secrets', 'report:secrets.high-entropy-literal']);
      expect(JSON.stringify(h.reported)).not.toContain(SECRET);
      // A secret candidate is verified from its metadata only: no source context at all.
      expect(h.verified).toHaveLength(1);
      expect(h.verified[0]?.kind).toBe('secret');
      expect(h.verified[0]).not.toHaveProperty('context');
    } finally {
      cleanup();
    }
  });

  it('a rejected verdict is kept but counted as rejected', async () => {
    const { paths, cleanup } = await folder();
    try {
      const h = harness({
        sast: () => Promise.resolve(sastResult([candidate({ ruleId: 'sql.string-concat' })])),
        verdict: () => ({
          verdict: 'not_vulnerable',
          verification: 'llm_rejected',
          confidence: 0.2,
          rationale: 'Parameterised.',
          lines: [],
          failure: null,
          calls: [],
        }),
      });
      const scanner = new ScannerRun(h.host);
      scanner.startBackground(paths);
      await scanner.scan({ pages: PAGES, appStarted: true, phaseMs: 5_000 });
      expect(h.reported[0]?.finding).toMatchObject({
        verification: 'llm_rejected',
        confidence: 0.2,
      });
      expect(scanner.summary().verification).toEqual({ confirmed: 0, rejected: 1, unverified: 0 });
    } finally {
      cleanup();
    }
  });

  it('still scans when the app did not start; the header rules are not run', async () => {
    const { paths, cleanup } = await folder();
    try {
      const h = harness({ sast: () => Promise.resolve(sastResult([])) });
      const scanner = new ScannerRun(h.host);
      scanner.startBackground(paths);
      await scanner.scan({ pages: [], appStarted: false, phaseMs: 5_000 });
      expect(h.calls.sast).toBe(1);
      expect(h.calls.headers).toBe(0);
      expect(scanner.summary()).toMatchObject({
        status: 'completed',
        headers: { status: 'not_run', reason: 'app_not_started' },
      });
    } finally {
      cleanup();
    }
  });

  it('attach without a project folder: SAST and audit are not run, nothing is called', async () => {
    const h = harness({ headers: [HEADER_CANDIDATE] });
    const scanner = new ScannerRun(h.host);
    scanner.startBackground(null);
    await scanner.scan({ pages: PAGES, appStarted: true, phaseMs: 5_000 });
    expect(h.calls.sast).toBe(0);
    expect(h.calls.audit).toHaveLength(0);
    expect(scanner.summary()).toEqual({
      status: 'completed',
      sast: { status: 'not_run', reason: 'no_project_folder', filesScanned: 0, filesSkipped: 0 },
      headers: { status: 'completed' },
      verification: { confirmed: 0, rejected: 0, unverified: 0 },
      audit: { status: 'not_run', reason: 'no_project_folder' },
    });
  });

  it('reports incomplete coverage on attach when zero documents were checked', async () => {
    const scanner = new ScannerRun(harness({ pagesChecked: 0 }).host);
    scanner.startBackground(null);
    await scanner.scan({ pages: [], appStarted: true, phaseMs: 5_000 });
    expect(scanner.summary().status).toBe('incomplete');
  });

  it('Quick mode starts nothing and reports not_run quick_mode', async () => {
    const { paths, cleanup } = await folder();
    try {
      const h = harness({ enabled: false });
      const scanner = new ScannerRun(h.host);
      scanner.startBackground(paths);
      await scanner.scan({ pages: PAGES, appStarted: true, phaseMs: 5_000 });
      scanner.finish(null);
      expect(h.calls).toEqual({ sast: 0, audit: [], headers: 0 });
      expect(h.reported).toHaveLength(0);
      expect(scanner.summary()).toMatchObject({
        status: 'not_run',
        reason: 'quick_mode',
        audit: { status: 'not_run', reason: 'quick_mode' },
      });
    } finally {
      cleanup();
    }
  });

  it('hands the audit the run trust, mode and a folder; a running walk is stopped at the scan budget', async () => {
    const { paths, cleanup } = await folder();
    try {
      let sastSignal: AbortSignal | undefined;
      const h = harness({
        sast: () =>
          new Promise<SastResult>((resolve) => {
            // Returns what it has once aborted, like the real walk.
            const check = setInterval(() => {
              if (sastSignal?.aborted === true) {
                clearInterval(check);
                resolve({ ...sastResult([]), status: 'incomplete', aborted: true });
              }
            }, 5);
          }),
      });
      const stage = h.host.stage;
      if (stage === undefined) throw new Error('no stage');
      const sast = stage.sast.bind(stage);
      const host: ScannerRunHost = {
        ...h.host,
        stage: {
          ...stage,
          sast: (input) => {
            sastSignal = input.signal;
            return sast(input);
          },
        },
      };
      const scanner = new ScannerRun(host);
      scanner.startBackground(paths);
      await scanner.scan({ pages: PAGES, appStarted: true, phaseMs: 50 });
      expect(h.calls.audit[0]).toMatchObject({ mode: 'standard', paths });
      expect(scanner.summary()).toMatchObject({
        status: 'incomplete',
        sast: { status: 'incomplete' },
      });
      expect(h.logs.some((log) => log.text.includes('did not finish within'))).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('a run that ends before SCANNING still reports computed findings, as incomplete', async () => {
    const { paths, cleanup } = await folder();
    try {
      const h = harness({
        sast: () => Promise.resolve(sastResult([candidate({ ruleId: 'code.eval-non-literal' })])),
      });
      const scanner = new ScannerRun(h.host);
      scanner.startBackground(paths);
      await new Promise((resolve) => setTimeout(resolve, 10));
      scanner.finish('deadline');
      expect(h.reported.map((entry) => entry.finding.verification)).toEqual(['unverified']);
      expect(h.verified).toHaveLength(0);
      expect(scanner.summary()).toMatchObject({
        status: 'incomplete',
        reason: 'deadline',
        verification: { confirmed: 0, rejected: 0, unverified: 1 },
      });
      // Finishing twice reports nothing more.
      scanner.finish('cancelled');
      expect(h.reported).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it('finishes quickly with a large candidate set and keeps critical findings at the cap', async () => {
    const { paths, cleanup } = await folder();
    try {
      const first = candidate({ ruleId: 'code.eval-non-literal', severity: 'low' });
      const candidates = Array.from({ length: 20_000 }, (_, index) => ({
        ...first,
        target: `src/${String(Math.floor(index / 2))}.ts`,
      }));
      candidates.push({ ...first, target: 'src/critical.ts', severity: 'critical' });
      const h = harness({ sast: () => Promise.resolve(sastResult(candidates)) });
      const scanner = new ScannerRun(h.host);
      scanner.startBackground(paths);
      await Promise.resolve(); // The already-resolved SAST result is available to finish().
      const start = performance.now();
      scanner.finish('cancelled');
      expect(performance.now() - start).toBeLessThan(1_000);
      const targets = h.reported.map(({ finding }) => finding.target);
      expect(new Set(targets).size).toBe(MAX_SCAN_CANDIDATES);
      expect(targets).toHaveLength(MAX_SCAN_CANDIDATES);
      expect(targets).toContain('src/critical.ts');
      expect(scanner.summary()).toMatchObject({
        status: 'incomplete',
        sast: { status: 'incomplete' },
      });
      expect(
        h.logs.some(({ level, text }) => level === 'warn' && text.includes('candidate limit')),
      ).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('bounds registration across callbacks and skips source verification when literals were omitted', async () => {
    const { paths, cleanup } = await folder();
    try {
      const values = Array.from(
        { length: MAX_SAST_SECRETS + 1 },
        (_, index) => `literal-${String(index).padStart(4, '0')}`,
      );
      const oversized = 'x'.repeat(MAX_SECRET_LENGTH + 1);
      const h = harness({
        sast: (input) => {
          input.registerSecrets([oversized, ...values.slice(0, 2)]);
          input.registerSecrets(values);
          return Promise.resolve(sastResult([candidate({ ruleId: 'code.eval-non-literal' })]));
        },
      });
      const scanner = new ScannerRun(h.host);
      scanner.startBackground(paths);
      await scanner.scan({ pages: [], appStarted: false, phaseMs: 5_000 });
      const redactor = h.host.redactor();
      const redact = (text: string): string => redactor.redact(text);
      expect(redact(values[0] ?? '')).toBe('[REDACTED:dynamic]');
      const overCount = values.at(-1) ?? '';
      expect(redact(overCount)).toBe(overCount);
      expect(redact(oversized)).toBe(oversized);
      expect(h.verified).toEqual([]);
      expect(scanner.summary().sast.status).toBe('incomplete');
    } finally {
      cleanup();
    }
  });

  it('stops verifying when the run is stopped and lets finish report the rest', async () => {
    const { paths, cleanup } = await folder();
    try {
      const h = harness({
        sast: () =>
          Promise.resolve(
            sastResult([
              candidate({ ruleId: 'a.rule', confidence: 0.7 }),
              candidate({ ruleId: 'b.rule', confidence: 0.6 }),
            ]),
          ),
      });
      const verify = h.host.verify.bind(h.host);
      const host: ScannerRunHost = {
        ...h.host,
        verify: async (input) => {
          const outcome = await verify(input);
          h.work.abort(new Error('deadline'));
          return outcome;
        },
      };
      const scanner = new ScannerRun(host);
      scanner.startBackground(paths);
      await expect(
        scanner.scan({ pages: PAGES, appStarted: true, phaseMs: 5_000 }),
      ).rejects.toThrow();
      scanner.finish('deadline');
      expect(h.reported.map((entry) => [entry.finding.ruleId, entry.finding.verification])).toEqual(
        [
          ['a.rule', 'llm_confirmed'],
          ['b.rule', 'unverified'],
        ],
      );
      expect(scanner.summary()).toMatchObject({ status: 'incomplete', reason: 'deadline' });
    } finally {
      cleanup();
    }
  });
});
