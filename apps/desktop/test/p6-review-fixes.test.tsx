import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RunInProgressError, answerProbeQuestion, canStartRun, startRun } from '../src/app/backend';
import { ExchangeBlock } from '../src/components/HttpExchangeViewer';
import { phaseSegments } from '../src/components/PhaseBar';
import { ProbeAuthorisationDialog } from '../src/components/ProbeAuthorisationDialog';
import { ProbeNote } from '../src/components/ProbeNote';
import { ProbeSummaryCard } from '../src/components/ProbeSummaryCard';
import { SecuritySummaryStrip } from '../src/components/SecuritySummaryStrip';
import { createDemoBackend } from '../src/dev/demo-backend';
import {
  DEMO_PROBE_EXCHANGES,
  DEMO_PROBE_FINDINGS,
  DEMO_REUSED_ADMIN,
  demoAdminRequest,
} from '../src/dev/demo-probes';
import { demoHistoryRuns } from '../src/dev/demo-run';
import type { RunBackend } from '../src/engine/run-backend';
import type { RunState } from '../src/engine/run-state';
import { createRunStore, installRunStore, runStore } from '../src/engine/run-store';
import { parseExchange, visibleBodyLines } from '../src/ui/exchange';
import { acceptsPromptAnswer, openProbeRequest, probeQuestionShown } from '../src/ui/probe-answer';
import { preRunRequest, probeCardView } from '../src/ui/probes';
import {
  auditBlockState,
  probesIncomplete,
  securityMarkedPartial,
  securityRows,
  securityState,
} from '../src/ui/security';

const NOW = Date.UTC(2026, 11, 7, 12);
const stored = (runId: string): RunState => {
  const run = demoHistoryRuns(NOW).find((entry) => entry.runId === runId);
  if (run === undefined) throw new Error(`no run ${runId}`);
  return run;
};
const SOURCES = import.meta.glob<string>(['../src/**/*.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const source = (name: string): string => {
  const entry = Object.entries(SOURCES).find(([file]) => file.endsWith(name));
  if (entry === undefined) throw new Error(`no source ${name}`);
  return entry[1];
};

describe('#2 IDOR evidence shows structure only', () => {
  const idorRow = () => {
    const run = stored('37');
    const row = securityRows(run.findings, DEMO_PROBE_FINDINGS, run.score).find(
      (entry) => entry.id === 'probe-idor',
    );
    if (row === undefined) throw new Error('no idor row');
    return row;
  };

  it('reduces a legacy IDOR body with another user’s values to its keys', () => {
    const legacy =
      '{\n  "id": 1043,\n  "total": "19.00",\n  "shippingAddress": "12 Harbour Lane"\n}';
    expect(visibleBodyLines('probe.idor.id-manipulation', legacy)).toEqual({
      lines: ['{', '  "id": …', '  "total": …', '  "shippingAddress": …', '}'],
      withheld: 'keys',
    });
    expect(visibleBodyLines('probe.idor.id-manipulation', '<p>Order 1043 for Bob</p>')).toEqual({
      lines: [],
      withheld: 'all',
    });
    const exchange = parseExchange(
      JSON.stringify({
        method: 'GET',
        url: 'http://localhost:5173/api/orders/1043',
        status: 200,
        headers: {},
        bodyExcerpt: legacy,
      }),
    );
    if (exchange === null) throw new Error('not parsed');
    const html = renderToStaticMarkup(<ExchangeBlock exchange={exchange} row={idorRow()} />);
    expect(html).not.toContain('19.00');
    expect(html).not.toContain('Harbour');
    expect(html).toContain('keys only');
  });

  it('shows the stored structure and ownership proof of a neighbour', () => {
    const exchange = parseExchange(JSON.stringify(DEMO_PROBE_EXCHANGES['probe-ex:probe-idor:3']));
    if (exchange === null) throw new Error('not parsed');
    const html = renderToStaticMarkup(<ExchangeBlock exchange={exchange} row={idorRow()} />);
    expect(html).toContain('owner field: none found');
    expect(html).toContain('structure only');
  });
});

describe('#3 #8 the disclosure follows the engine’s request, never a guess', () => {
  const render = (kind: 'attached' | 'reused') =>
    renderToStaticMarkup(
      <ProbeAuthorisationDialog
        open
        variant="in_run"
        request={{ ...demoAdminRequest(30_000), kind }}
        serviceTag="admin · reused"
        onAuthorise={() => undefined}
        onDecline={() => undefined}
        onClose={() => undefined}
      />,
    );

  it('words an attached (or proxied) origin as such and claims nothing about other services', () => {
    const attached = render('attached');
    expect(attached).toContain('Probe this origin as well?');
    expect(attached).not.toContain('reused it');
    expect(attached).not.toContain('probed without asking');
    expect(attached).toContain('>attached<');
    const reused = render('reused');
    expect(reused).toContain('Probe a reused service as well?');
    expect(reused).not.toContain('probed without asking');
  });

  it('describes managed probing with the proxy exception', () => {
    const html = renderToStaticMarkup(
      <ProbeNote note={{ kind: 'managed', services: ['web', 'api'] }} />,
    );
    expect(html).toContain('unless the service forwards requests to another host');
    expect(html).not.toContain('so Verdict probes them without asking');
  });
});

describe('#4 #10 #14 dialogs', () => {
  it('accepts a pre-run answer only from the prompt open now', () => {
    expect(acceptsPromptAnswer({ id: 2, open: true, busy: null }, 2)).toBe(true);
    expect(acceptsPromptAnswer({ id: 2, open: false, busy: null }, 2)).toBe(false);
    expect(acceptsPromptAnswer({ id: 3, open: true, busy: null }, 2)).toBe(false);
    expect(acceptsPromptAnswer({ id: 2, open: true, busy: 'decline' }, 2)).toBe(false);
    expect(acceptsPromptAnswer(null, 2)).toBe(false);
  });

  it('makes a closing dialog inert at once and refocuses Decline for each new question', () => {
    const dialog = source('components/Dialog.tsx');
    expect(dialog).toContain('panel.current.inert = !open');
    expect(dialog).toContain('[open, initialFocus, focusKey]');
    expect(source('components/ProbeAuthorisationDialog.tsx')).toContain('focusKey=');
  });

  it('shows one question at a time', () => {
    const entry = {};
    expect(probeQuestionShown(entry, { approval: null, fallback: null })).toBe(true);
    expect(probeQuestionShown(entry, { approval: {}, fallback: null })).toBe(false);
    expect(probeQuestionShown(entry, { approval: null, fallback: 'down' })).toBe(false);
    expect(probeQuestionShown(null, { approval: null, fallback: null })).toBe(false);
  });

  it('keeps the actions in view: the panel fits the viewport and its body scrolls', () => {
    const html = renderToStaticMarkup(
      <ProbeAuthorisationDialog
        open
        variant="pre_run"
        request={preRunRequest('http://localhost:5173')}
        onAuthorise={() => undefined}
        onDecline={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('max-h-[calc(100vh-48px)]');
    expect(html).toMatch(/min-h-0 flex-1 overflow-y-auto[^"]*" data-dialog-body/);
  });
});

describe('#5 the attach target needs an explicit choice', () => {
  it('does not choose the attach URL on focus', () => {
    const dashboard = source('screens/DashboardScreen.tsx');
    expect(dashboard).not.toContain('onFocus=');
    expect(dashboard).not.toContain('onChoose');
  });
});

describe('#7 #8 #9 launches and decisions', () => {
  beforeEach(() => {
    installRunStore(createRunStore());
  });

  it('starts one run at a time, whatever entry point asks', async () => {
    const backend = createDemoBackend({ speed: 1000 });
    const params = {
      target: { kind: 'attach' as const, url: 'http://localhost:5173' },
      mode: 'quick' as const,
    };
    const first = startRun(backend, params);
    expect(canStartRun()).toBe(false);
    await expect(startRun(backend, params)).rejects.toBeInstanceOf(RunInProgressError);
    const runId = await first;
    // The run is live now: still refused.
    await expect(startRun(backend, params)).rejects.toBeInstanceOf(RunInProgressError);
    await backend.cancelRun(runId);
  });

  it('gives the pre-run decline to the engine at the start, never as an in-run answer', async () => {
    const answers: [string, string, boolean][] = [];
    const starts: (readonly string[] | undefined)[] = [];
    const base = createDemoBackend({ speed: 1000 });
    const backend: RunBackend = {
      ...base,
      startRun: (_params, options) => {
        starts.push(options?.probeDeclined);
        return Promise.resolve({ ok: true, runId: '77' });
      },
      answerProbeAuthorisation: (runId, origin, authorise) => {
        answers.push([runId, origin, authorise]);
        return Promise.resolve(true);
      },
    };
    await startRun(
      backend,
      { target: { kind: 'attach', url: 'http://localhost:5173' }, mode: 'deep' },
      { probeDeclined: ['http://localhost:5173'] },
    );
    expect(runStore().getState().probeDecisions['77']).toEqual({
      'http://localhost:5173': 'declined',
    });
    const ask = (origin: string) => {
      runStore()
        .getState()
        .receive(
          {
            runId: '77',
            event: {
              type: 'log',
              level: 'info',
              message: 'asks',
              probeAuthorisation: { ...demoAdminRequest(1000), origin, kind: 'attached' },
            },
          },
          Date.now(),
        );
    };
    expect(starts).toEqual([['http://localhost:5173']]);
    ask('http://localhost:5173');
    ask(DEMO_REUSED_ADMIN);
    await Promise.resolve();
    // The engine records the declined origin without asking; the renderer sends no answer.
    expect(answers).toEqual([]);
    // The declined origin never opens the dialog; the other one does.
    const run = runStore().getState().current;
    const next = openProbeRequest(
      run?.probes?.requests ?? [],
      runStore().getState().probeDecisions['77'],
    );
    expect(next?.request.origin).toBe(DEMO_REUSED_ADMIN);
  });

  it('keeps answers with the run and records a refusal as no longer pending', async () => {
    const outcomes = [true, false];
    const backend = {
      ...createDemoBackend(),
      answerProbeAuthorisation: () => Promise.resolve(outcomes.shift() ?? false),
    };
    expect(await answerProbeQuestion(backend, '45', DEMO_REUSED_ADMIN, true)).toBe(true);
    // A repeated answer the engine refuses does not undo the accepted one.
    expect(await answerProbeQuestion(backend, '45', DEMO_REUSED_ADMIN, true)).toBe(false);
    expect(runStore().getState().probeDecisions['45']?.[DEMO_REUSED_ADMIN]).toBe('authorised');
    expect(await answerProbeQuestion(backend, '46', DEMO_REUSED_ADMIN, false)).toBe(false);
    expect(runStore().getState().probeDecisions['46']?.[DEMO_REUSED_ADMIN]).toBe(
      'no_longer_pending',
    );
    const dialog = renderToStaticMarkup(
      <ProbeAuthorisationDialog
        open
        variant="in_run"
        request={demoAdminRequest(1000)}
        notPending
        onAuthorise={vi.fn()}
        onDecline={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(dialog).toContain('No longer pending');
    expect(dialog).not.toContain('not probed in');
    expect(dialog).not.toContain('data-testid="probe-authorise"');
  });
});

describe('#11 #12 #13 recorded counts and states', () => {
  it('takes the probe finding total from the summary while findings load', () => {
    const run = stored('37');
    const view = probeCardView(run, run.lastEventMs, null);
    expect(view?.findings).toEqual({ total: 6, counted: null, unverified: null });
    const html = renderToStaticMarkup(view === null ? null : <ProbeSummaryCard view={view} />);
    expect(html).not.toContain('none recorded');
    expect(html).toContain('counting loads with the findings');
  });

  it('marks the strip partial from the breakdown when unfinished probes are the only reason', () => {
    const run = stored('34');
    const score = run.score;
    if (score?.breakdown?.security === undefined) throw new Error('no breakdown');
    const onlyProbes = {
      ...score,
      breakdown: {
        ...score.breakdown,
        security: { ...score.breakdown.security, unverifiedHigh: 0, partial: true },
      },
    };
    expect(securityMarkedPartial(onlyProbes)).toBe(true);
    expect(probesIncomplete(onlyProbes)).toBe(true);
    const html = renderToStaticMarkup(
      <SecuritySummaryStrip
        state={securityState({ ...run, score: onlyProbes }, run.startedAt, null)}
        penalty={onlyProbes.breakdown.security.penalty}
        counted={null}
        partial={null}
        markedPartial
        probesIncomplete
        counts={null}
        unverifiedNote={null}
        scanner={run.summary?.scanner}
        scanMs={null}
        audit={auditBlockState(run.summary?.scanner, { mode: 'deep', attach: false })}
      />,
    );
    expect(html).toContain('data-testid="security-partial"');
    expect(html).toContain('Partial: probes did not finish');
  });

  it('counts only what the breakdown records in the incomplete footer', () => {
    const run = stored('34');
    const view = probeCardView(run, run.lastEventMs, null);
    expect(view?.footer).not.toContain('kept and counted');
    expect(view?.footer).toMatch(/The score counts \d+ probe rule-and-target/);
  });

  it('uses the stored probe summary for the phase bar of a run read back without phases', () => {
    for (const [runId, incomplete] of [
      ['37', false],
      ['34', true],
    ] as const) {
      const run = stored(runId);
      const phases = { ...run.phases };
      delete phases.probing;
      const segment = phaseSegments({ ...run, phases }, 0).find((s) => s.key === 'probing');
      expect(segment).toMatchObject({ state: 'done', timeUnknown: true });
      expect(segment?.incomplete === true).toBe(incomplete);
    }
  });
});
