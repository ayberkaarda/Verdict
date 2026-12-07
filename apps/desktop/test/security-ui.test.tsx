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
  penaltyBreakdown,
  securityCounts,
  securityRows,
  securityState,
  splitTarget,
  weightSegments,
} from '../src/ui/security';

const T0 = 1_700_000_000_000;
const rows = () => securityRows([], DEMO_SECURITY_FINDINGS);
const rowById = (id: string) => {
  const row = rows().find((entry) => entry.id === id);
  if (row === undefined) throw new Error(`no row ${id}`);
  return row;
};

describe('security rows', () => {
  it('counts deterministic and verified (≥ 0.80) findings, once per rule and target', () => {
    const list = rows();
    const counts = securityCounts(list);
    expect(counts).toMatchObject({ total: 8, counted: 5, unverified: 2, rejected: 1 });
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
    const { penalty, security, lines } = penaltyBreakdown(list);
    expect(penalty).toBe(0.67);
    expect(security).toBe(0.33);
    expect(lines.map((line) => [line.severity, line.count])).toEqual([
      ['critical', 1],
      ['high', 1],
      ['medium', 1],
      ['low', 2],
    ]);
  });

  it('keeps the scanner confidence of a verified finding and shows the verified one apart', () => {
    const sql = rows().find((row) => row.id === 'sec-sql-search');
    expect(sql).toMatchObject({ confidence: 0.74, verifiedConfidence: 0.91, counted: true });
    const rejected = rows().find((row) => row.id === 'sec-eval-template');
    expect(rejected).toMatchObject({ confidence: 0.58, verifiedConfidence: 0.12, impact: 0 });
  });

  it('does not count an LLM-verified finding below 0.80, and charges a repeated rule once', () => {
    const sqlFinding = DEMO_SECURITY_FINDINGS.find((finding) => finding.id === 'sec-sql-search');
    if (sqlFinding === undefined) throw new Error('fixture');
    const base = securityEvent(sqlFinding);
    const low: FindingSummary = { ...base, id: 'low', confidence: 0.79 };
    const twice: FindingSummary = {
      ...base,
      id: 'twice',
      confidence: 0.95,
      verification: 'deterministic',
    };
    const again: FindingSummary = { ...twice, id: 'again' };
    const list = securityRows([low, twice, again], undefined);
    expect(list.find((row) => row.id === 'low')?.counted).toBe(false);
    expect(list.filter((row) => row.impact > 0)).toHaveLength(1);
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
    expect(filterRows(list, { severity: 'high', state: 'any', query: '' })).toHaveLength(2);
    expect(filterRows(list, { severity: 'all', state: 'unverified', query: '' })).toHaveLength(2);
    expect(filterRows(list, { severity: 'all', state: 'any', query: 'localhost' })).toHaveLength(3);
    expect(filterRows(list, { severity: 'all', state: 'any', query: 'search.ts' })).toHaveLength(1);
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

  it('says a failed audit timed out and names the command', () => {
    const state = auditBlockState(demoScannerSummary({ audit: 'failed' }), managed);
    expect(state.title).toBe('Did not complete: registry.npmjs.org did not answer in time');
    expect(state.body).toBe(
      'pnpm audit --json exited with code 1 (ETIMEDOUT registry.npmjs.org). No result was used.',
    );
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
        state="any"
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
    const run = replayDemoRun(
      { runId: '40', startedAt: T0, mode: 'standard' },
      demoRunEvents({
        startedAt: T0,
        mode: 'standard',
        planner: true,
        scanner: { audit: 'no_consent' },
      }),
    );
    expect(run.score?.security).toBe(0.33);
    expect(run.summary?.scanner?.status).toBe('completed');
    const html = renderToStaticMarkup(<HealthPanel run={run} />);
    expect(html).toContain('Penalty 0.67 from 5 counted findings');
    expect(html).toContain('Not counted: 2 unverified, 1 rejected');
    expect(html).toContain('Dependency audit not run · no consent');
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
      'Scanner did not complete: its 1:30 share of the budget ran out after 171 files',
    );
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

  it('keeps Quick at three weights and re-normalises an n/a security by 0.80', () => {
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
    const score = {
      overall: 0.8,
      functional: 0.8,
      stability: 0.9,
      a11y: 0.9,
      security: null,
      notes: [],
    };
    expect(weightSegments('quick', score).map((segment) => segment.effective)).toEqual([
      0.5,
      0.3,
      0.2,
      null,
    ]);
    const standard = weightSegments('standard', score).map((segment) =>
      segment.effective === null ? null : Math.round(segment.effective * 100) / 100,
    );
    expect(standard).toEqual([0.5, 0.31, 0.19, null]);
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
    const granted = demo.grant(first);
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
    expect(demo.grant(stale).consented).toBe(false);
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
