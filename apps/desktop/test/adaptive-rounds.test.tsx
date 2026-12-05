import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AdaptiveRoundsPanel, roundOutcomes } from '../src/components/AdaptiveRoundsPanel';
import { phaseSegments } from '../src/components/PhaseBar';
import { demoRunEvents, replayDemoRun } from '../src/dev/demo-run';
import {
  ADAPTIVE_ROUNDS,
  adaptiveOf,
  applyRunEvent,
  createRunState,
} from '../src/engine/run-state';
import { MODES } from '../src/ui/modes';

// ADAPTING in the renderer (SPEC §3.1, §4.7): each round is followed from its phase events, its
// log line and the tests that start inside it; the first pass keeps its Run and Analyze segments.

const T0 = 1_700_000_000_000;

function fail(): never {
  throw new Error('missing round');
}
const MODELS = { planner: true, analyzer: true };

function standardRun(untilMs = Number.POSITIVE_INFINITY, planner = true) {
  const events = demoRunEvents({ startedAt: T0, planner, mode: 'standard', adaptive: true });
  return {
    events,
    run: replayDemoRun({ runId: '43', startedAt: T0, mode: 'standard' }, events, untilMs),
  };
}

function firstAt(events: ReturnType<typeof demoRunEvents>, match: (message: string) => boolean) {
  const found = events.find((entry) => entry.event.type === 'log' && match(entry.event.message));
  if (found === undefined) throw new Error('no such log line');
  return found.atMs;
}

describe('adaptive rounds in the run state', () => {
  it('keeps the round count per mode in step with the mode cards', () => {
    expect(MODES.map((mode) => ADAPTIVE_ROUNDS[mode.mode])).toEqual(
      MODES.map((mode) => mode.adaptiveRounds),
    );
  });

  it('follows both rounds with their counts, tests and stop reason', () => {
    const { run } = standardRun();
    const adaptive = adaptiveOf(run);
    expect(adaptive.rounds.map((round) => round.stage)).toEqual(['done', 'done']);
    expect(adaptive.rounds[0]).toMatchObject({
      round: 1,
      requested: 8,
      focusAreas: 5,
      accepted: 6,
      duplicates: 1,
      irrelevant: 1,
    });
    expect(adaptive.rounds[0]?.testIds).toHaveLength(6);
    expect(adaptive.rounds[1]?.testIds).toHaveLength(3);
    expect(adaptive.stop).toBe('every adaptive round of this mode ran');
    expect(roundOutcomes(adaptive.rounds[0] ?? adaptive.rounds[1] ?? fail(), run.tests)).toEqual({
      passed: 5,
      failed: 1,
      running: 0,
    });
  });

  it('leaves the first Run and Analyze segments alone while a round runs its specs', () => {
    const { run, events } = standardRun();
    const firstRunDone = events.find(
      (entry) =>
        entry.event.type === 'phase' &&
        entry.event.phase === 'running' &&
        entry.event.status === 'done',
    );
    expect(run.phases.running?.endedMs).toBe(firstRunDone?.atMs);
    expect(run.phases.adapting?.status).toBe('done');
  });

  it('names the round in the live log', () => {
    const { run } = standardRun();
    const lines = run.logs.map((row) => row.message);
    expect(lines).toContain('phase adapting · round 1 of 2');
    expect(lines).toContain('phase adapting · round 2 of 2');
  });

  it('marks ADAPTING skipped without a planner model', () => {
    const { run } = standardRun(Number.POSITIVE_INFINITY, false);
    expect(adaptiveOf(run)).toMatchObject({ rounds: [], skipped: true });
    const adapt = phaseSegments(run, 0, { planner: false, analyzer: false }).filter(
      (segment) => segment.adaptive === true,
    );
    expect(adapt).toEqual([
      expect.objectContaining({ label: 'Adapt', state: 'skipped', reason: 'skipped · no model' }),
    ]);
  });

  it('reads records stored before adaptive rounds existed', () => {
    const state = createRunState({
      runId: 'old',
      mode: 'standard',
      target: { kind: 'managed', projectPath: 'D:\\p' },
      startedAt: T0,
    });
    const legacy = { ...state };
    delete legacy.adaptive;
    const next = applyRunEvent(
      legacy,
      { type: 'phase', phase: 'adapting', status: 'started', elapsedMs: 10 },
      10,
    );
    expect(adaptiveOf(next).rounds).toHaveLength(1);
  });
});

describe('phase bar adaptive segments', () => {
  it('shows a done round with its added specs and the next one active', () => {
    const { events } = standardRun();
    const second = firstAt(events, (message) => message.startsWith('adaptive round 2:'));
    const { run } = standardRun(second - 2000);
    const segments = phaseSegments(run, second - 2000, MODELS);
    const adapt = segments.filter((segment) => segment.adaptive === true);
    expect(adapt.map((segment) => [segment.label, segment.state])).toEqual([
      ['Adapt 1', 'done'],
      ['Adapt 2', 'active'],
    ]);
    expect(adapt[0]?.doneNote).toBe('+6');
    // Between Analyze and Scan.
    const keys = segments.map((segment) => segment.key);
    expect(keys.indexOf('adapt-1')).toBe(keys.indexOf('analyzing') + 1);
    expect(keys.indexOf('scanning')).toBe(keys.indexOf('adapt-2') + 1);
  });

  it('has no adaptive segment in Quick', () => {
    const run = replayDemoRun({ runId: '42', startedAt: T0 });
    expect(phaseSegments(run, 0, MODELS).some((segment) => segment.adaptive === true)).toBe(false);
  });
});

describe('adaptive rounds panel', () => {
  it('renders the active round with its pulse and progress, and dropped-spec reasons', () => {
    const { events } = standardRun();
    const second = firstAt(events, (message) => message.startsWith('adaptive round 2:'));
    const { run } = standardRun(second + 1500);
    const html = renderToStaticMarkup(<AdaptiveRoundsPanel run={run} elapsed={second + 1500} />);
    expect(html).toContain('round 2 of 2');
    expect(html).toContain('6 added');
    expect(html).toContain('1 duplicate');
    expect(html).toContain('1 not relevant');
    expect(html).toContain('Duplicate · ');
    expect(html).toContain('animate-pulse-soft');
    expect(html).toContain('data-stage="running"');
  });

  it('says why no round ran without a model', () => {
    const { run } = standardRun(Number.POSITIVE_INFINITY, false);
    const html = renderToStaticMarkup(<AdaptiveRoundsPanel run={run} elapsed={0} />);
    expect(html).toContain('skipped · no model');
    expect(html).toContain('No planner model can be used');
  });
});
