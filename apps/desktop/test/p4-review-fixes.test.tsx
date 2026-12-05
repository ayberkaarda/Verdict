import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AdaptiveRoundsPanel } from '../src/components/AdaptiveRoundsPanel';
import { dialogKeyAction } from '../src/components/Dialog';
import { OpenApiApprovalDialog } from '../src/components/OpenApiApprovalDialog';
import {
  loadApprovalRows,
  revokedSubset,
  withApproval,
} from '../src/components/OpenApiApprovalsPanel';
import { phaseSegments } from '../src/components/PhaseBar';
import { createDemoHistoryBackend } from '../src/dev/demo-history';
import { DEMO_OPENAPI_CHECKLIST, demoSeed } from '../src/dev/demo-run';
import type { HistoryBackend } from '../src/engine/history-backend';
import type { RunListItem } from '../src/engine/history-types';
import type { RunEvent } from '../src/engine/run-events';
import {
  type RunState,
  adaptiveKnown,
  adaptiveOf,
  applyRunEvent,
  createRunState,
  openapiOf,
} from '../src/engine/run-state';
import { createRunStore } from '../src/engine/run-store';
import { runStateFromDetail } from '../src/ui/history-view';
import {
  answerError,
  beginAnswer,
  initialAnswerState,
  openRequest,
  settleAnswer,
} from '../src/ui/openapi-answer';

// Regression tests for the Phase 4 UI review (.orchestra/p4-ui-review.md), one block per finding.

const T0 = 1_700_000_000_000;
const API = 'http://localhost:3001';
const MODELS = { planner: true, analyzer: true };

function play(events: RunEvent[], mode: 'standard' | 'deep' = 'standard'): RunState {
  let state = createRunState({
    runId: '7',
    mode,
    target: { kind: 'managed', projectPath: 'D:\\p' },
    startedAt: T0,
  });
  events.forEach((event, index) => {
    state = applyRunEvent(state, event, index * 100);
  });
  return state;
}

const phase = (
  name: Extract<RunEvent, { type: 'phase' }>['phase'],
  status: 'started' | 'done' | 'skipped',
  elapsedMs: number,
): RunEvent => ({ type: 'phase', phase: name, status, elapsedMs });
const log = (message: string): RunEvent => ({ type: 'log', level: 'info', message });

describe('#1 #10 dialog dismissal and focus trap', () => {
  it('does not close on Escape when the dialog is not dismissible', () => {
    const base = { shiftKey: false, atStart: false, atEnd: false };
    expect(dialogKeyAction({ ...base, key: 'Escape', dismissible: true })).toBe('close');
    expect(dialogKeyAction({ ...base, key: 'Escape', dismissible: false })).toBeNull();
  });

  it('keeps Shift+Tab inside when focus is on the panel itself', () => {
    expect(
      dialogKeyAction({
        key: 'Tab',
        shiftKey: true,
        dismissible: false,
        atStart: true,
        atEnd: false,
      }),
    ).toBe('wrap-to-last');
  });

  it('renders the OpenAPI dialog as not dismissible', () => {
    const html = renderToStaticMarkup(
      <OpenApiApprovalDialog
        request={{ origin: API, checklist: [...DEMO_OPENAPI_CHECKLIST] }}
        serviceTag="api · reused"
        projectName="p"
        busy={null}
        error={null}
        onApprove={() => undefined}
        onSkip={() => undefined}
      />,
    );
    expect(html).toContain('data-dismissible="false"');
  });
});

describe('#2 #3 #9 answering an approval request', () => {
  it('refuses a second answer while one is in flight', () => {
    const busy = beginAnswer(initialAnswerState, API, 'approve');
    expect(busy).not.toBeNull();
    expect(beginAnswer(busy ?? initialAnswerState, API, 'skip')).toBeNull();
  });

  it('keeps the request open with an error when the engine does not accept the answer', () => {
    const busy = beginAnswer(initialAnswerState, API, 'approve') ?? initialAnswerState;
    const settled = settleAnswer(busy, API, { accepted: false });
    expect(settled.busy).toBeNull();
    expect(settled.answered.has(API)).toBe(false);
    expect(answerError(settled, API)).toMatch(/not accepted/);
    const pending = [{ origin: API, checklist: [] }];
    expect(openRequest(pending, settled)?.origin).toBe(API);
    const accepted = settleAnswer(busy, API, { accepted: true });
    expect(openRequest(pending, accepted)).toBeNull();
  });

  it('shows an error only for the origin it belongs to', () => {
    const busy = beginAnswer(initialAnswerState, API, 'skip') ?? initialAnswerState;
    const failed = settleAnswer(busy, API, { error: 'engine gone' });
    expect(answerError(failed, API)).toBe('engine gone');
    expect(answerError(failed, 'http://localhost:4000')).toBeNull();
  });
});

describe('#4 adapting skipped for a reason other than the model', () => {
  it('names the stop reason in the bar and the panel', () => {
    const run = play([
      phase('analyzing', 'done', 1000),
      phase('adapting', 'skipped', 1100),
      log("adapting stopped: the run's test cap is reached"),
    ]);
    const adapt = phaseSegments(run, 2000, MODELS).filter((segment) => segment.adaptive === true);
    expect(adapt.map((segment) => segment.reason)).toEqual(['skipped · test cap']);
    const html = renderToStaticMarkup(<AdaptiveRoundsPanel run={run} elapsed={2000} />);
    expect(html).not.toContain('no model');
    expect(html).not.toContain('No planner model');
    expect(html).toContain('test cap is reached');
  });
});

describe('#5 a round with nothing to follow up', () => {
  it('drops the round the engine entered but never asked for', () => {
    const run = play([
      phase('adapting', 'started', 1000),
      phase('adapting', 'done', 2000),
      log(
        'adaptive round 1: requested 8 spec(s) for 2 focus area(s); 3 accepted, 0 duplicate(s), 0 irrelevant',
      ),
      phase('running', 'started', 2100),
      phase('running', 'done', 5000),
      phase('analyzing', 'skipped', 5000),
      phase('adapting', 'started', 5100),
      phase('adapting', 'done', 5100),
      log('adapting stopped: the analysis left nothing to follow up'),
    ]);
    expect(adaptiveOf(run).rounds.map((round) => round.round)).toEqual([1]);
    const adapt = phaseSegments(run, 6000, MODELS).filter((segment) => segment.adaptive === true);
    expect(adapt.map((segment) => segment.state)).toEqual(['done', 'skipped']);
  });
});

describe('#6 a stored run this window did not follow', () => {
  it('does not claim that no round ran', async () => {
    const store = createRunStore({ seed: demoSeed(T0) });
    const history = createDemoHistoryBackend(store);
    const detail = await history.getRun('40');
    if (detail === null) throw new Error('no run');
    const run = runStateFromDetail(detail);
    expect(run.mode).toBe('standard');
    expect(adaptiveKnown(run)).toBe(false);
    const html = renderToStaticMarkup(<AdaptiveRoundsPanel run={run} elapsed={0} />);
    expect(html).not.toContain('No adaptive round ran');
    expect(html).toContain('not stored');
    const adapt = phaseSegments(run, 0, MODELS).filter((segment) => segment.adaptive === true);
    expect(adapt.every((segment) => segment.reason === '')).toBe(true);
  });
});

describe('#7 revoking twice in a row', () => {
  it('builds the next subset from the stored set the engine returned', async () => {
    const store = createRunStore({ seed: demoSeed(T0) });
    const history = createDemoHistoryBackend(store);
    const [row] = await loadApprovalRows(history);
    if (row === undefined) throw new Error('no approval');
    const first = withApproval(
      row,
      await history.revokeOpenApiOperations(
        row.projectId,
        row.origin,
        revokedSubset(row, 'GET /health'),
      ),
    );
    const second = await history.revokeOpenApiOperations(
      row.projectId,
      row.origin,
      revokedSubset(first, 'GET /api/cart'),
    );
    expect(second.operations).toEqual(['GET /api/categories', 'GET /api/stores']);
    // The stale row still holds the revoked operation: the engine refuses that subset.
    await expect(
      history.revokeOpenApiOperations(
        row.projectId,
        row.origin,
        revokedSubset(row, 'GET /api/cart'),
      ),
    ).rejects.toThrow(/stored approval/);
  });
});

describe('#8 approvals of projects with older runs', () => {
  it('pages through every run to find the projects', async () => {
    const item = (id: string, projectId: string): RunListItem =>
      ({ id, projectId, projectName: projectId }) as unknown as RunListItem;
    const listed: string[] = [];
    const history = {
      listRuns: (params?: { cursor?: string }) =>
        Promise.resolve(
          params?.cursor === undefined
            ? { runs: [item('2', 'recent')], nextCursor: 'page-2' }
            : { runs: [item('1', 'older')], nextCursor: null },
        ),
      listOpenApiApprovals: (projectId: string) => {
        listed.push(projectId);
        return Promise.resolve([{ projectId, origin: API, operations: [], approvedAt: T0 }]);
      },
    } as unknown as HistoryBackend;
    const rows = await loadApprovalRows(history);
    expect(listed.sort()).toEqual(['older', 'recent']);
    expect(rows).toHaveLength(2);
  });
});

describe('#6 a finished run that reported nothing about ADAPTING', () => {
  it('is treated as unknown rather than as "no round ran"', () => {
    const finished = applyRunEvent(
      play([phase('running', 'done', 1000)]),
      {
        type: 'run_finished',
        partial: false,
        summary: {
          runId: '7',
          status: 'completed',
          partial: false,
          partialReason: null,
          mode: 'standard',
          target: { kind: 'managed', projectPath: 'D:\\p' },
          startedAt: T0,
          finishedAt: T0 + 2000,
          pages: [],
          tests: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, timeout: 0 },
          score: null,
          diagnosis: [],
          error: null,
        },
      },
      2000,
    );
    expect(adaptiveKnown(finished)).toBe(false);
    expect(renderToStaticMarkup(<AdaptiveRoundsPanel run={finished} elapsed={0} />)).toContain(
      'not stored',
    );
  });
});

describe('#11 a workspace document whose path has a space', () => {
  it('still records the source and operation count', () => {
    const run = play([log('OpenAPI document found at docs/api spec.yaml with 12 operation(s)')]);
    expect(Object.values(openapiOf(run).documents)).toEqual([
      { source: 'docs/api spec.yaml', operations: 12 },
    ]);
  });
});
