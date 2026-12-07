import { ProbeAuthorisationRequestSchema, ProbeSummarySchema } from '@verdict/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HealthPanel } from '../src/components/HealthPanel';
import { ExchangeBlock } from '../src/components/HttpExchangeViewer';
import { phaseSegments } from '../src/components/PhaseBar';
import { ProbeAuthorisationDialog } from '../src/components/ProbeAuthorisationDialog';
import { ProbeNote } from '../src/components/ProbeNote';
import { SecurityFindingDetail } from '../src/components/SecurityFindingDetail';
import { SecurityFindingList } from '../src/components/SecurityFindingList';
import { createDemoBackend } from '../src/dev/demo-backend';
import {
  DEMO_PROBE_EXCHANGES,
  DEMO_PROBE_FINDINGS,
  DEMO_PROBE_KINDS,
  DEMO_REUSED_ADMIN,
  demoAdminRequest,
  demoProbeSummary,
} from '../src/dev/demo-probes';
import { demoHistoryRuns, demoRunEvents, replayDemoRun } from '../src/dev/demo-run';
import type { RunEvent } from '../src/engine/run-events';
import { applyRunEvent, createRunState, probesOf } from '../src/engine/run-state';
import { parseExchange } from '../src/ui/exchange';
import {
  beginProbeAnswer,
  closeWithdrawn,
  initialProbeAnswers,
  openProbeRequest,
  probeKey,
  settleProbeAnswer,
} from '../src/ui/probe-answer';
import {
  PROBE_ANSWER_GRACE_MS,
  attachHostLine,
  nextRunPrefill,
  preRunRequest,
  probeCardView,
  probeFindingFacts,
  probeHealthNote,
  probeHost,
  probeNoteCase,
  requestTiming,
} from '../src/ui/probes';
import { filterRows, securityCounts, securityRows } from '../src/ui/security';

const T0 = 1_700_000_000_000;
const NOW = Date.UTC(2026, 11, 7, 12);
const history = () => demoHistoryRuns(NOW);
const stored = (runId: string) => {
  const run = history().find((entry) => entry.runId === runId);
  if (run === undefined) throw new Error(`no run ${runId}`);
  return run;
};
const deepEvents = () =>
  demoRunEvents({
    startedAt: T0,
    mode: 'deep',
    planner: true,
    adaptive: true,
    visual: true,
    scanner: { audit: 'no_consent' },
    probes: 'managed',
  });
const probingStart = () => {
  const entry = deepEvents().find(
    ({ event }) =>
      event.type === 'phase' && event.phase === 'probing' && event.status === 'started',
  );
  if (entry === undefined) throw new Error('no probing phase');
  return entry.atMs;
};
const liveAt = (ms: number) =>
  replayDemoRun({ runId: '42', startedAt: T0, mode: 'deep' }, deepEvents(), ms);

describe('loopback classification and the Dashboard probe note', () => {
  it('treats localhost, 127.0.0.0/8 and [::1] as loopback, everything else as not', () => {
    expect(probeHost('http://localhost:5173').kind).toBe('loopback');
    expect(probeHost('127.4.5.6:80').kind).toBe('loopback');
    expect(probeHost('http://[::1]:8080')).toMatchObject({
      kind: 'loopback',
      origin: 'http://[::1]:8080',
    });
    expect(probeHost('http://192.168.1.40:8080').kind).toBe('other');
    expect(probeHost('http://shop.localhost:3000').kind).toBe('other');
    expect(probeHost('ftp://localhost').kind).toBe('invalid');
    expect(attachHostLine('http://localhost:5173').text).toBe(
      'Loopback · localhost · Deep asks before probing it',
    );
    expect(attachHostLine('http://10.0.0.7').text).toContain('probes will not run');
    expect(attachHostLine('http://').text).toBe('Not a valid URL yet.');
  });

  it('picks the note from mode and target', () => {
    expect(probeNoteCase('quick', { kind: 'managed', services: [] }).kind).toBe('mode');
    expect(probeNoteCase('deep', { kind: 'managed', services: ['web', 'api'] }).kind).toBe(
      'managed',
    );
    expect(probeNoteCase('deep', { kind: 'attach', url: 'http://localhost:5173/app' })).toEqual({
      kind: 'attach',
      url: 'http://localhost:5173/app',
      origin: 'http://localhost:5173',
    });
    const remote = probeNoteCase('deep', { kind: 'attach', url: 'http://192.168.1.40:8080' });
    expect(remote).toEqual({ kind: 'non_loopback', host: '192.168.1.40' });
    const html = renderToStaticMarkup(<ProbeNote note={remote} />);
    expect(html).toContain('Probes will not run: non-loopback target');
    expect(html).not.toContain('Probe limits');
    const managed = renderToStaticMarkup(
      <ProbeNote note={{ kind: 'managed', services: ['web', 'api'] }} />,
    );
    expect(managed).toContain('web and api start from this trusted workspace');
    expect(managed).toContain('Six probes, at most 150 requests');
  });

  it('builds a pre-run question the shared contract accepts', () => {
    const request = preRunRequest('http://localhost:5173');
    expect(ProbeAuthorisationRequestSchema.safeParse(request).success).toBe(true);
    expect(ProbeAuthorisationRequestSchema.safeParse(demoAdminRequest(42_000)).success).toBe(true);
  });

  it('opens the Dashboard for the attach origin, or Deep only for a reused service', () => {
    const attach = { target: { kind: 'attach' as const, url: 'http://localhost:5173/' } };
    expect(nextRunPrefill(attach, 'http://localhost:5173')).toEqual({
      mode: 'deep',
      attachUrl: 'http://localhost:5173',
    });
    const managed = { target: { kind: 'managed' as const, projectPath: 'D:\\x' } };
    expect(nextRunPrefill(managed, DEMO_REUSED_ADMIN)).toEqual({ mode: 'deep', attachUrl: null });
  });
});

describe('the pre-run and in-run authorisation dialog', () => {
  const request = preRunRequest('http://localhost:5173');
  const render = (props: Partial<Parameters<typeof ProbeAuthorisationDialog>[0]>) =>
    renderToStaticMarkup(
      <ProbeAuthorisationDialog
        open
        variant="in_run"
        request={request}
        onAuthorise={() => undefined}
        onDecline={() => undefined}
        onClose={() => undefined}
        {...props}
      />,
    );

  it('shows a countdown only when the engine sent an estimate', () => {
    expect(render({ countdown: { remainingMs: 42_000, totalMs: 60_000 } })).toContain(
      'role="timer"',
    );
    expect(render({ countdown: { remainingMs: 42_000, totalMs: 60_000 } })).toContain('0:42');
    expect(render({ countdown: null })).not.toContain('role="timer"');
  });

  it('removes the answer buttons once the question is withdrawn', () => {
    const open = render({});
    expect(open).toContain('data-testid="probe-authorise"');
    const withdrawn = render({ withdrawn: true, runLabel: '#45' });
    expect(withdrawn).toContain('Withdrawn: probing started without an answer');
    expect(withdrawn).not.toContain('data-testid="probe-authorise"');
    expect(withdrawn).not.toContain('data-testid="probe-decline"');
    expect(withdrawn).toContain('data-testid="probe-close"');
  });

  it('records in-run requests, times them from the estimate and withdraws them after the grace', () => {
    const start = probingStart();
    const before = liveAt(start - 30_000);
    const [entry] = probesOf(before).requests;
    if (entry === undefined) throw new Error('no request');
    expect(entry.request.origin).toBe(DEMO_REUSED_ADMIN);
    const timing = requestTiming(before, entry, start - 30_000);
    expect(timing).toEqual({ kind: 'open', deadlineMs: start + PROBE_ANSWER_GRACE_MS });
    const after = liveAt(start + 100);
    expect(requestTiming(after, entry, start + PROBE_ANSWER_GRACE_MS - 1).kind).toBe('open');
    expect(requestTiming(after, entry, start + PROBE_ANSWER_GRACE_MS).kind).toBe('withdrawn');
    const noEstimate = { ...entry, request: { ...entry.request, answerByMs: undefined } };
    expect(requestTiming(before, noEstimate, 0)).toEqual({ kind: 'open', deadlineMs: null });
  });

  it('binds answers to run and origin: a stale reply changes nothing, a refused one withdraws', () => {
    const key = probeKey('45', DEMO_REUSED_ADMIN);
    const other = probeKey('46', DEMO_REUSED_ADMIN);
    const busy = beginProbeAnswer(initialProbeAnswers, key, 'authorise');
    if (busy === null) throw new Error('not started');
    expect(beginProbeAnswer(busy, other, 'decline')).toBeNull();
    expect(settleProbeAnswer(busy, other, DEMO_REUSED_ADMIN, { accepted: true })).toBe(busy);
    const refused = settleProbeAnswer(busy, key, DEMO_REUSED_ADMIN, { accepted: false });
    expect(refused.refused.has(key)).toBe(true);
    expect(refused.closed.has(key)).toBe(false);
    const closed = closeWithdrawn(refused, key, DEMO_REUSED_ADMIN);
    expect(closed.closed.get(key)?.outcome).toBe('withdrawn');
    const entries = probesOf(liveAt(probingStart() - 1000)).requests;
    expect(openProbeRequest('45', entries, closed)).toBeNull();
    expect(openProbeRequest('46', entries, closed)).not.toBeNull();
  });

  it('keeps pre-run origins with the run, never in History storage beyond the record', () => {
    const run = createRunState({
      runId: '46',
      mode: 'deep',
      target: { kind: 'attach', url: 'http://localhost:5173' },
      startedAt: T0,
      probeOrigins: ['http://localhost:5173'],
    });
    expect(probesOf(run).preAuthorised).toEqual(['http://localhost:5173']);
    const event: RunEvent = {
      type: 'log',
      level: 'warn',
      message: 'asks',
      probeAuthorisation: demoAdminRequest(1000),
    };
    const twice = applyRunEvent(applyRunEvent(run, event, 10), event, 20);
    expect(probesOf(twice).requests).toHaveLength(1);
    expect(probesOf(twice).requests[0]?.receivedMs).toBe(20);
  });

  it('demo backend accepts one answer for the reused service and refuses everything else', async () => {
    const backend = createDemoBackend({ speed: 1000 });
    const start = await backend.startRun({
      target: { kind: 'managed', projectPath: 'D:\\work\\northwind-shop' },
      mode: 'deep',
    });
    if (!start.ok) throw new Error(start.message);
    expect(await backend.answerProbeAuthorisation(start.runId, 'http://localhost:9', true)).toBe(
      false,
    );
    expect(await backend.answerProbeAuthorisation(start.runId, DEMO_REUSED_ADMIN, true)).toBe(true);
    expect(await backend.answerProbeAuthorisation(start.runId, DEMO_REUSED_ADMIN, false)).toBe(
      false,
    );
    expect(await backend.answerProbeAuthorisation('999', DEMO_REUSED_ADMIN, true)).toBe(false);
    await backend.cancelRun(start.runId);
  });
});

describe('phase bar', () => {
  it('adds a Probe segment sized by probeMs to Deep only', () => {
    const deep = phaseSegments(stored('37'), 0);
    const probe = deep.find((segment) => segment.key === 'probing');
    expect(probe).toMatchObject({ weightMs: 90_000, state: 'done', probe: true });
    expect(phaseSegments(stored('40'), 0).some((segment) => segment.key === 'probing')).toBe(false);
    expect(phaseSegments(stored('41'), 0).some((segment) => segment.key === 'probing')).toBe(false);
  });

  it('marks probes stopped at the deadline incomplete and unauthorised ones skipped', () => {
    expect(phaseSegments(stored('34'), 0).find((s) => s.key === 'probing')).toMatchObject({
      state: 'done',
      incomplete: true,
    });
    expect(phaseSegments(stored('33'), 0).find((s) => s.key === 'probing')).toMatchObject({
      state: 'skipped',
      reason: 'not authorised',
    });
  });
});

describe('probe summary card and findings', () => {
  it('accepts every demo probe summary under the shared contract', () => {
    for (const kind of DEMO_PROBE_KINDS) {
      expect(ProbeSummarySchema.safeParse(demoProbeSummary(kind)).success).toBe(true);
      expect(ProbeSummarySchema.safeParse(demoProbeSummary(kind, 'answered')).success).toBe(true);
    }
  });

  it('shows the recorded summary of a completed run, without recomputing the score', () => {
    const run = stored('37');
    const rows = securityRows(run.findings, DEMO_PROBE_FINDINGS, run.score);
    const view = probeCardView(run, run.lastEventMs, rows);
    expect(view).toMatchObject({ phase: 'completed', chip: 'Completed', requests: 70, probed: 2 });
    expect(view?.findings).toEqual({ total: 6, counted: 5, unverified: 1 });
    expect(view?.origins.find((row) => row.status === 'not_answered')?.next).toBe(true);
    expect(view?.notAuthorised).toBeNull();
    const idor = rows.find((row) => row.id === 'probe-idor');
    expect(idor?.share.kind).toBe('not_counted');
  });

  it('offers authorising on the next run when no origin was authorised', () => {
    const run = stored('33');
    const view = probeCardView(run, run.lastEventMs, []);
    expect(view).toMatchObject({ phase: 'not_run', probed: 0 });
    expect(view?.notAuthorised).toEqual({ origin: 'http://localhost:5173', declined: false });
    expect(view?.probes.every((probe) => probe.status === 'not_run')).toBe(true);
  });

  it('leaves per-probe results open while PROBING runs', () => {
    const run = liveAt(probingStart() + 3000);
    const view = probeCardView(run, probingStart() + 3000, null);
    expect(view?.phase).toBe('probing');
    expect(view?.requests).toBeNull();
    expect(view?.probes.every((probe) => probe.status === null)).toBe(true);
  });

  it('filters by source and badges rows in Deep runs', () => {
    const run = stored('37');
    const rows = securityRows(run.findings, DEMO_PROBE_FINDINGS, run.score);
    const probes = filterRows(rows, { severity: 'all', state: 'open', query: '', source: 'probe' });
    expect(probes.map((row) => row.id).sort()).toEqual(
      DEMO_PROBE_FINDINGS.map((finding) => finding.id).sort(),
    );
    const counts = securityCounts(rows);
    expect(counts.source.probe).toBe(6);
    const html = renderToStaticMarkup(
      <SecurityFindingList
        rows={probes}
        total={rows.length}
        counts={counts}
        scope="SAST · probes"
        severity="all"
        state="open"
        query=""
        selectedId={null}
        onSeverity={() => undefined}
        onState={() => undefined}
        onQuery={() => undefined}
        onSelect={() => undefined}
        source="probe"
        onSource={() => undefined}
        probes
      />,
    );
    expect(html).toContain('data-source="probe"');
    expect(html).toContain('All sources');
    expect(html).toContain('text-accent">{id}</span>');
    expect(html).toContain('Probe findings come from deterministic checks');
  });

  it('shows an unverified ID manipulation finding as not scored, with its ownership note', () => {
    const run = stored('37');
    const rows = securityRows(run.findings, DEMO_PROBE_FINDINGS, run.score);
    const row = rows.find((entry) => entry.id === 'probe-idor');
    if (row === undefined) throw new Error('no idor row');
    const facts = probeFindingFacts(run, row);
    expect(facts).toMatchObject({ requests: 14, origin: 'managed', noOwnership: true });
    const html = renderToStaticMarkup(<SecurityFindingDetail row={row} probe={facts} />);
    expect(html).toContain('not scored: unverified, no ownership signal');
    expect(html).toContain('data-testid="idor-ownership-note"');
    expect(html).toContain('Probe confidence');
    expect(html).toContain('14 of 24');
  });
});

describe('HTTP exchange viewer', () => {
  it('shows the reflected marker literally, as text', () => {
    const text = JSON.stringify(DEMO_PROBE_EXCHANGES['probe-ex:probe-xss:1']);
    const exchange = parseExchange(text);
    if (exchange === null) throw new Error('not parsed');
    const run = stored('37');
    const row = securityRows(run.findings, DEMO_PROBE_FINDINGS, run.score).find(
      (entry) => entry.id === 'probe-xss',
    );
    if (row === undefined) throw new Error('no xss row');
    const html = renderToStaticMarkup(<ExchangeBlock exchange={exchange} row={row} />);
    expect(html).toContain('&lt;vrdct-4f1a9c02be71&gt;');
    expect(html).not.toContain('<vrdct-');
    expect(html).toContain('aria-current="true"');
  });

  it('lists a missing decisive header as not sent and never parses junk', () => {
    expect(parseExchange('<html>')).toBeNull();
    expect(parseExchange('{"method":1}')).toBeNull();
    const exchange = parseExchange(JSON.stringify(DEMO_PROBE_EXCHANGES['probe-ex:probe-rate:2']));
    if (exchange === null) throw new Error('not parsed');
    const run = stored('37');
    const row = securityRows(run.findings, DEMO_PROBE_FINDINGS, run.score).find(
      (entry) => entry.id === 'probe-rate',
    );
    if (row === undefined) throw new Error('no rate row');
    expect(renderToStaticMarkup(<ExchangeBlock exchange={exchange} row={row} />)).toContain(
      '(not sent)',
    );
  });

  it('is never rendered as markup anywhere in the renderer', () => {
    const sources = import.meta.glob<string>(['../src/**/*.tsx'], {
      query: '?raw',
      import: 'default',
      eager: true,
    });
    for (const [file, source] of Object.entries(sources)) {
      expect(source.includes('dangerouslySetInnerHTML='), file).toBe(false);
    }
  });
});

describe('health panel with probes', () => {
  it('names unfinished probes when they mark security partial', () => {
    const run = stored('34');
    expect(probeHealthNote(run, 4)).toMatchObject({ kind: 'incomplete', reason: 'deadline' });
    const html = renderToStaticMarkup(<HealthPanel run={run} stored={[]} />);
    expect(html).toContain('Partial: probes did not finish (deadline)');
    expect(html).toContain('Session after logout incomplete, login rate limit not run');
    expect(html).toContain('The run reached its 45:00 budget while probing');
    expect(html).toContain('kept from the probes that ran');
  });

  it('says probes did not run without marking them partial, and reports completion', () => {
    const notRun = renderToStaticMarkup(<HealthPanel run={stored('33')} stored={[]} />);
    expect(notRun).toContain('Probes not run · not authorised');
    expect(notRun).not.toContain('probes did not finish');
    const done = renderToStaticMarkup(<HealthPanel run={stored('37')} stored={[]} />);
    expect(done).toContain('Probes completed · 70 of 150 requests');
    expect(done).toMatch(/of them from probes/);
  });
});
