import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { auditLine } from '../src/components/AuditConsentsPanel';
import {
  AuditConsentDialog,
  auditBlockedReason,
  auditVariant,
} from '../src/components/AuditConsentDialog';
import { DependencyAuditBlock } from '../src/components/DependencyAuditBlock';
import { HealthPanel } from '../src/components/HealthPanel';
import { SecurityFindingDetail } from '../src/components/SecurityFindingDetail';
import { SecurityFindingList } from '../src/components/SecurityFindingList';
import { VerificationChip } from '../src/components/VerificationChip';
import { createDemoAudit } from '../src/dev/demo-audit';
import { DEMO_PROJECT_PATH, demoRunEvents, replayDemoRun } from '../src/dev/demo-run';
import {
  DEMO_ADVISORIES,
  DEMO_SECURITY_FINDINGS,
  QUICK_SCANNER,
  demoScannerSummary,
  securityEvent,
} from '../src/dev/demo-security';
import type { FindingSummary } from '../src/engine/run-events';
import { createRunState } from '../src/engine/run-state';
import {
  auditBlockState,
  filterRows,
  keptWeight,
  partialSecurity,
  penaltyLines,
  securityCounts,
  securityRows,
  securityState,
  splitTarget,
  weightSegments,
} from '../src/ui/security';

const T0 = 1_700_000_000_000;
/** The recorded Standard run (no audit consent): its score carries the scorer's breakdown. */
const standardRun = () =>
  replayDemoRun(
    { runId: '40', startedAt: T0, mode: 'standard' },
    demoRunEvents({
      startedAt: T0,
      mode: 'standard',
      planner: true,
      scanner: { audit: 'no_consent' },
    }),
  );
const rows = () => securityRows([], DEMO_SECURITY_FINDINGS, standardRun().score);
const rowById = (id: string) => {
  const row = rows().find((entry) => entry.id === id);
  if (row === undefined) throw new Error(`no row ${id}`);
  return row;
};

describe('security rows', () => {
  it('takes what counted from the scorer breakdown, once per rule and target', () => {
    const list = rows();
    const counts = securityCounts(list);
    expect(counts).toMatchObject({ total: 8, open: 7, counted: 5, unverified: 2, rejected: 1 });
    expect(list.map((row) => row.severity)).toEqual([
      'critical',
      'high',
      'high',
      'medium',
      'medium',
      'medium',
      'low',
      'low',
    ]);
    const table = penaltyLines(standardRun().score);
    expect(table?.penalty).toBe(0.67);
    expect(table?.lines.map((line) => [line.severity, line.count])).toEqual([
      ['critical', 1],
      ['high', 1],
      ['medium', 1],
      ['low', 2],
    ]);
  });

  it('shows the stored confidence once, without an invented scanner confidence', () => {
    const sql = rows().find((row) => row.id === 'sec-sql-search');
    expect(sql).toMatchObject({ confidence: 0.91, share: { kind: 'charged', penalty: 0.2 } });
    const rejected = rows().find((row) => row.id === 'sec-eval-template');
    expect(rejected).toMatchObject({ confidence: 0.12, share: { kind: 'not_counted' } });
  });

  it('attributes nothing without a breakdown, and charges a repeated rule and target once', () => {
    expect(
      securityRows([], DEMO_SECURITY_FINDINGS).every((row) => row.share.kind === 'unknown'),
    ).toBe(true);
    expect(securityCounts(securityRows([], DEMO_SECURITY_FINDINGS)).counted).toBeNull();
    const sqlFinding = DEMO_SECURITY_FINDINGS.find((finding) => finding.id === 'sec-sql-search');
    if (sqlFinding === undefined) throw new Error('fixture');
    const base = securityEvent(sqlFinding);
    const twice: FindingSummary = { ...base, id: 'twice', verification: 'deterministic' };
    const again: FindingSummary = { ...twice, id: 'again' };
    const low: FindingSummary = { ...base, id: 'low', confidence: 0.79 };
    const score = standardRun().score;
    const list = securityRows([twice, again, low], undefined, score);
    expect(list.map((row) => row.share.kind)).toEqual(['charged', 'covered', 'covered']);
    // A confirmed finding below 0.80 stays "LLM-verified", not "unverified".
    expect(filterRows(list, { severity: 'all', state: 'unverified', query: '' })).toHaveLength(0);
  });

  it('leaves accessibility scanner findings out', () => {
    const a11y: FindingSummary = {
      id: 'f-axe-1',
      source: 'scanner',
      severity: 'medium',
      title: 'Images have no alt text',
      target: '/products',
    };
    expect(securityRows([a11y], undefined)).toEqual([]);
  });

  it('filters by severity, verification state and rule, file or URL', () => {
    const list = rows();
    expect(filterRows(list, { severity: 'high', state: 'open', query: '' })).toHaveLength(2);
    expect(filterRows(list, { severity: 'all', state: 'unverified', query: '' })).toHaveLength(2);
    expect(filterRows(list, { severity: 'all', state: 'open', query: 'localhost' })).toHaveLength(
      3,
    );
    expect(filterRows(list, { severity: 'all', state: 'open', query: 'search.ts' })).toHaveLength(
      1,
    );
    // Rejected findings are opt-in: hidden by the default filter, listed under Rejected.
    expect(filterRows(list, { severity: 'all', state: 'open', query: '' })).toHaveLength(7);
    expect(filterRows(list, { severity: 'all', state: 'rejected', query: '' })).toHaveLength(1);
  });

  it('splits a file target from its position and leaves URLs whole', () => {
    expect(splitTarget('apps/api/src/orders/search.ts:48:7')).toEqual({
      path: 'apps/api/src/orders/search.ts',
      position: ':48:7',
      kind: 'file',
    });
    expect(splitTarget('http://localhost:5173/')).toMatchObject({ kind: 'url', position: '' });
  });

  it('names the package and lockfile of a dependency advisory', () => {
    const [advisory] = securityRows([], DEMO_ADVISORIES);
    expect(advisory).toMatchObject({
      kind: 'package',
      source: 'audit',
      path: 'lodash · pnpm-lock.yaml',
    });
  });
});

describe('dependency audit block', () => {
  const managed = { mode: 'standard' as const, attach: false };
  it.each([
    ['ran', 'ran', '3 advisories', undefined],
    ['no_consent', 'no_consent', 'Not run', 'enable'],
    ['registry_changed', 'registry_changed', 'Not run', 'review'],
    ['attach', 'attach', 'Not run', undefined],
    ['failed', 'failed', 'Did not complete', undefined],
  ] as const)('%s', (audit, kind, chip, action) => {
    const state = auditBlockState(demoScannerSummary({ audit }), managed);
    expect(state).toMatchObject({ kind, chip });
    expect(state.action).toBe(action);
  });

  it('reports Quick mode without a consent action', () => {
    const state = auditBlockState(QUICK_SCANNER, { mode: 'quick', attach: false });
    expect(state).toMatchObject({ kind: 'quick', title: 'Not run: Quick mode has no scanner' });
    expect(state.action).toBeUndefined();
  });

  it('words a failed audit from its recorded message only', () => {
    const state = auditBlockState(demoScannerSummary({ audit: 'failed' }), managed);
    expect(state.title).toBe('Did not complete: the audit failed');
    expect(state.body).toBe(
      'pnpm audit --json exited with code 1 (ETIMEDOUT registry.npmjs.org). No result was used.',
    );
  });

  it('reports a not-run timeout or cancellation without inventing what happened', () => {
    const base = demoScannerSummary({ audit: 'no_consent' });
    const timeout = auditBlockState(
      { ...base, audit: { status: 'not_run', reason: 'timeout' } },
      managed,
    );
    expect(timeout).toMatchObject({ kind: 'not_run', title: 'Not run: the audit timed out' });
    expect(timeout.body).not.toContain('registry');
    const cancelled = auditBlockState(
      { ...base, audit: { status: 'not_run', reason: 'cancelled' } },
      managed,
    );
    expect(cancelled.body).not.toContain('before it started');
  });

  it('never calls missing advisories a clean result', () => {
    const summary = demoScannerSummary({ audit: 'ran' });
    const state = auditBlockState(summary, managed);
    const render = (load: Parameters<typeof DependencyAuditBlock>[0]['load']) =>
      renderToStaticMarkup(
        <DependencyAuditBlock state={state} audit={summary.audit} advisories={[]} load={load} />,
      );
    expect(render({ status: 'loading' })).toContain('Loading the stored advisories');
    expect(render({ status: 'error', message: 'gone' })).toContain('could not be read');
    expect(render({ status: 'ready' })).not.toContain('No advisories above info level');
  });

  it('renders every not-run state with "never lowers the score" and the action only when asked', () => {
    for (const audit of ['no_consent', 'registry_changed', 'attach', 'failed'] as const) {
      const state = auditBlockState(demoScannerSummary({ audit }), managed);
      const html = renderToStaticMarkup(
        <DependencyAuditBlock
          state={state}
          audit={undefined}
          advisories={[]}
          onConsent={() => undefined}
        />,
      );
      expect(html).toContain('A skipped audit never lowers the score.');
      expect(html.includes('audit-consent-open')).toBe(state.action !== undefined);
    }
  });

  it('lists advisories with their fixed version when the audit ran', () => {
    const state = auditBlockState(demoScannerSummary({ audit: 'ran' }), managed);
    const html = renderToStaticMarkup(
      <DependencyAuditBlock
        state={state}
        audit={demoScannerSummary({ audit: 'ran' }).audit}
        advisories={securityRows([], DEMO_ADVISORIES)}
      />,
    );
    expect(html).toContain('deps.advisory:GHSA-35jh-r3h4-6jhm');
    expect(html).toContain('4.17.21');
    expect(html).toContain('pnpm audit --json');
    // Only run-time metadata: no lockfile or package count borrowed from today's status.
    expect(html).not.toContain('packages from');
  });
});

describe('security list and detail', () => {
  it('marks the selected row, words the score impact and shows verification chips', () => {
    const list = rows();
    const html = renderToStaticMarkup(
      <SecurityFindingList
        rows={list}
        total={list.length}
        counts={securityCounts(list)}
        scope="SAST · dependency audit no consent"
        severity="all"
        state="open"
        query=""
        selectedId="sec-sql-search"
        onSeverity={() => undefined}
        onState={() => undefined}
        onQuery={() => undefined}
        onSelect={() => undefined}
      />,
    );
    expect(html).toContain('aria-pressed="true" data-finding="sec-sql-search"');
    expect(html).toContain('aria-label="lowers security by 0.40"');
    expect(html).toContain('aria-label="not counted"');
    expect(html).toMatch(/LLM-verified(<!-- -->)? 0\.91/);
    expect(html).toMatch(/Rejected(<!-- -->)? 0\.12/);
  });

  it('shows the recorded verifier observation and a single confidence', () => {
    const sql = rowById('sec-sql-search');
    const html = renderToStaticMarkup(<SecurityFindingDetail row={sql} />);
    expect(html).toContain('Verifier (vulnerable)');
    expect(html).toContain('Confidence after verification');
    expect(html).not.toContain('Scanner confidence');
    expect(html).not.toContain('0.74');
  });

  it('shows a code excerpt with the flagged line and a masked secret note', () => {
    const stripe = rowById('sec-stripe-key');
    const html = renderToStaticMarkup(<SecurityFindingDetail row={stripe} />);
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('sk_live_51H••••Qx3f');
    expect(html).toContain('The value is masked here, in stored findings and in exports.');
    expect(html).toContain('critical weight, counted once for this rule and target');
  });

  it('shows response headers for a header rule and says unverified findings are not counted', () => {
    const csp = rowById('sec-header-csp');
    expect(renderToStaticMarkup(<SecurityFindingDetail row={csp} />)).toContain(
      'not checked on http',
    );
    const exec = rowById('sec-exec-export');
    expect(renderToStaticMarkup(<SecurityFindingDetail row={exec} />)).toContain(
      'not counted until verified',
    );
  });

  it('carries glyph and word on every verification chip', () => {
    for (const verification of [
      'deterministic',
      'llm_confirmed',
      'unverified',
      'llm_rejected',
    ] as const) {
      const html = renderToStaticMarkup(
        <VerificationChip verification={verification} confidence={0.5} />,
      );
      expect(html).toContain('<svg');
      expect(html).toMatch(/Deterministic|LLM-verified|Unverified|Rejected/);
    }
  });
});

describe('health panel security', () => {
  it('scores a completed Standard scan with its penalty and notes', () => {
    const run = standardRun();
    expect(run.score?.security).toBe(0.33);
    expect(run.summary?.scanner?.status).toBe('completed');
    const html = renderToStaticMarkup(<HealthPanel run={run} />);
    expect(html).toContain('Penalty 0.67 from 5 counted findings');
    expect(html).toContain('Not counted: 2 unverified, 1 rejected');
    expect(html).toContain('Dependency audit not run · no consent');
  });

  it('marks the security score partial when high findings could not be verified', () => {
    const run = standardRun();
    const partial = partialSecurity(run.score);
    expect(partial).not.toBeNull();
    const html = renderToStaticMarkup(<HealthPanel run={run} />);
    expect(html).toContain('data-testid="security-partial"');
    expect(html).toContain(`${String(partial)} high or critical`);
    expect(html).toContain('could not be verified');
    const withoutPartial = {
      ...run,
      score:
        run.score?.breakdown?.security === undefined
          ? null
          : {
              ...run.score,
              breakdown: {
                ...run.score.breakdown,
                security: { ...run.score.breakdown.security, partial: false, unverifiedHigh: 0 },
              },
            },
    };
    expect(renderToStaticMarkup(<HealthPanel run={withoutPartial} />)).not.toContain(
      'security-partial',
    );
  });

  it('shows only the stored score and its complement for a score without a breakdown', () => {
    const run = standardRun();
    const legacy = {
      ...run,
      score:
        run.score === null
          ? null
          : {
              overall: run.score.overall,
              functional: run.score.functional,
              stability: run.score.stability,
              a11y: run.score.a11y,
              security: run.score.security,
              notes: run.score.notes,
            },
    };
    const html = renderToStaticMarkup(<HealthPanel run={legacy} />);
    expect(html).toContain('Penalty 0.67');
    expect(html).not.toContain('counted findings');
    expect(weightSegments(legacy.score)).toBeNull();
  });

  it('waits for the stored findings before counting a reopened run', () => {
    const run = { ...standardRun(), findings: [] };
    const html = renderToStaticMarkup(<HealthPanel run={run} />);
    expect(html).toContain('Penalty 0.67 from 5 counted findings');
    expect(html).toContain('–');
  });

  it('is n/a with the reason when the scan did not complete, and never 100', () => {
    const run = replayDemoRun(
      { runId: '46', startedAt: T0, mode: 'standard' },
      demoRunEvents({
        startedAt: T0,
        mode: 'standard',
        scanner: { audit: 'no_consent', incomplete: true },
      }),
    );
    expect(run.score?.security).toBeNull();
    const state = securityState(run, T0, 4);
    expect(state).toMatchObject({ kind: 'na', warn: true });
    expect(state.kind === 'na' ? state.reason : '').toBe(
      'Scanner did not complete: the run’s time ran out after 171 files',
    );
    const unexplained = {
      ...run,
      summary:
        run.summary?.scanner === undefined
          ? null
          : { ...run.summary, scanner: { ...run.summary.scanner, reason: undefined } },
    };
    const silent = securityState(unexplained, T0, null);
    expect(silent.kind === 'na' ? silent.reason : '').toContain('no reason was recorded');
  });

  it('shows scanning while SCANNING runs', () => {
    const events = demoRunEvents({
      startedAt: T0,
      mode: 'standard',
      scanner: { audit: 'no_consent' },
    });
    const started = events.find(
      ({ event }) =>
        event.type === 'phase' && event.phase === 'scanning' && event.status === 'started',
    );
    const startedAt = started?.atMs ?? Number.NaN;
    const run = replayDemoRun(
      { runId: '45', startedAt: T0, mode: 'standard' },
      events,
      startedAt + 500,
    );
    expect(securityState(run, T0 + startedAt + 500, 0).kind).toBe('scanning');
  });

  it('displays the weights the scorer recorded, never reconstructed from the mode', () => {
    const quick = createRunState({
      runId: '42',
      mode: 'quick',
      target: { kind: 'managed', projectPath: DEMO_PROJECT_PATH },
      startedAt: T0,
    });
    expect(securityState(quick, T0, 0)).toMatchObject({
      kind: 'na',
      reason: 'Not part of Quick mode',
    });
    const quickRun = replayDemoRun(
      { runId: '42', startedAt: T0 },
      demoRunEvents({ startedAt: T0 }),
    );
    expect(weightSegments(quickRun.score)?.map((segment) => segment.effective)).toEqual([
      0.5, 0.3, 0.2,
    ]);
    const incomplete = replayDemoRun(
      { runId: '46', startedAt: T0, mode: 'standard' },
      demoRunEvents({
        startedAt: T0,
        mode: 'standard',
        scanner: { audit: 'no_consent', incomplete: true },
      }),
    );
    expect(weightSegments(incomplete.score)?.map((segment) => segment.effective)).toEqual([
      0.5,
      0.3125,
      0.1875,
      null,
    ]);
    expect(keptWeight(incomplete.score)).toBe(0.8);
  });
});

describe('dependency audit consent', () => {
  const trusted = new Set([
    DEMO_PROJECT_PATH,
    'D:\\work\\pocket-ledger',
    'D:\\sites\\fieldnotes-blog',
  ]);
  const audit = () => createDemoAudit({ isTrusted: (path) => trusted.has(path), now: T0 });

  it('asks first, records the exact origin, and can be revoked', () => {
    const demo = audit();
    const first = demo.status(DEMO_PROJECT_PATH);
    expect(auditVariant(first)).toBe('ask');
    expect(auditLine(first)).toEqual({ tone: 'muted', text: 'Off · nothing is sent' });
    const granted = demo.grant(DEMO_PROJECT_PATH, first);
    expect(granted.consented).toBe(true);
    expect(auditLine(granted).text).toBe('On · allowed for https://registry.npmjs.org');
    expect(demo.revoke(DEMO_PROJECT_PATH)).toBe(true);
    expect(demo.status(DEMO_PROJECT_PATH).consent).toBeNull();
  });

  it('shows the changed variant when the registry moved, and records nothing for a stale dialog', () => {
    const demo = audit();
    const moved = demo.status('D:\\work\\pocket-ledger');
    expect(auditVariant(moved)).toBe('changed');
    expect(auditLine(moved).tone).toBe('warn');
    const stale = {
      ...moved,
      registry: { origin: 'https://registry.npmjs.org', source: 'default' as const },
    };
    expect(demo.grant('D:\\work\\pocket-ledger', stale).consented).toBe(false);
    // A selected folder that now resolves elsewhere records nothing either.
    const shown = demo.status(DEMO_PROJECT_PATH);
    expect(demo.grant('D:\\work\\northwind-copy', shown).consented).toBe(false);
  });

  it('refuses untrusted and unsupported folders', () => {
    const demo = audit();
    expect(auditBlockedReason(demo.status('D:\\work\\atlas-admin'))).toContain(
      'not a trusted workspace',
    );
    expect(auditBlockedReason(demo.status('D:\\sites\\fieldnotes-blog'))).toContain('bun');
    expect(auditBlockedReason(demo.status(DEMO_PROJECT_PATH))).toBeNull();
  });

  it('names the registry, the payload and the allow button by host', () => {
    const status = audit().status(DEMO_PROJECT_PATH);
    const html = renderToStaticMarkup(
      <AuditConsentDialog
        open
        prompt={{
          requestId: 1,
          path: DEMO_PROJECT_PATH,
          projectName: 'northwind-shop',
          status,
          error: null,
          busy: false,
        }}
        onAllow={() => undefined}
        onDecline={() => undefined}
      />,
    );
    expect(html).toContain('Allow dependency audit for northwind-shop?');
    expect(html).toContain('pnpm default · no .npmrc override');
    expect(html).toContain('1,284 ');
    expect(html).toMatch(/Allow audit via (<!-- -->)?registry\.npmjs\.org/);
    expect(html).toContain('Not now');
    expect(html).not.toContain('type="checkbox"');
    // The engine's own disclosure (scoped registries included) and the canonical folder.
    expect(html).toContain('data-testid="audit-consent-text"');
    expect(html).toContain('Scoped registries (@scope:registry) are ignored');
    expect(html).toContain(DEMO_PROJECT_PATH);
  });
});

describe('demo scanner summaries', () => {
  it('reports Quick runs as not run and Standard runs with their scanner', () => {
    const quick = replayDemoRun({ runId: '42', startedAt: T0 }, demoRunEvents({ startedAt: T0 }));
    expect(quick.summary?.scanner).toEqual(QUICK_SCANNER);
    expect(quick.phases.scanning?.status).toBe('skipped');
    const standard = replayDemoRun(
      { runId: '40', startedAt: T0, mode: 'standard' },
      demoRunEvents({ startedAt: T0, mode: 'standard', scanner: { audit: 'ran' } }),
    );
    expect(standard.phases.scanning?.status).toBe('done');
    expect(standard.summary?.scanner?.audit).toMatchObject({ status: 'completed', advisories: 3 });
    expect(standard.findings.filter((finding) => finding.category === 'security')).toHaveLength(11);
  });
});
