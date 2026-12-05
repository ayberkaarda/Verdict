import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OpenApiApprovalDialog } from '../src/components/OpenApiApprovalDialog';
import { loadApprovalRows } from '../src/components/OpenApiApprovalsPanel';
import { createDemoBackend } from '../src/dev/demo-backend';
import { createDemoHistoryBackend } from '../src/dev/demo-history';
import {
  DEMO_OPENAPI_CHECKLIST,
  demoRunEvents,
  demoSeed,
  replayDemoRun,
} from '../src/dev/demo-run';
import type { OpenApiApprovalRequest, RunEventEnvelope } from '../src/engine/run-events';
import { applyRunEvent, openapiOf } from '../src/engine/run-state';
import { createRunStore } from '../src/engine/run-store';
import {
  approvedKeys,
  checklistCounts,
  defaultSelection,
  filterOperations,
  listedOperations,
  pathParts,
  presetSelection,
} from '../src/ui/openapi';

// The OpenAPI operation approval (SPEC §9.4): only GET operations are listed, the parameterless
// ones start checked, the answer carries `GET /path` keys and the request closes when the engine
// logs the outcome.

const API = 'http://localhost:3001';
const checklist = [...DEMO_OPENAPI_CHECKLIST];
const REQUEST: OpenApiApprovalRequest = { origin: API, checklist };
const T0 = 1_700_000_000_000;

describe('approval checklist', () => {
  it('counts eligible GET, blocked GET and non-GET operations', () => {
    expect(checklistCounts(checklist)).toEqual({ eligible: 10, cannotRun: 1, nonGet: 5 });
    const listed = listedOperations(checklist);
    expect(listed).toHaveLength(11);
    expect(listed.every((entry) => entry.method === 'GET')).toBe(true);
    expect(listed.at(-1)?.ineligible).toBe('parameter_without_value');
  });

  it('pre-checks only operations without parameters', () => {
    expect([...defaultSelection(checklist)]).toEqual([
      'GET /health',
      'GET /api/categories',
      'GET /api/cart',
      'GET /api/stores',
    ]);
  });

  it('selects presets without ever including an operation that cannot run', () => {
    expect(presetSelection(checklist, 'all').size).toBe(10);
    expect(presetSelection(checklist, 'all').has('GET /api/users/{userId}/invoices')).toBe(false);
    expect(presetSelection(checklist, 'none').size).toBe(0);
    expect(presetSelection(checklist, 'parameterless')).toEqual(defaultSelection(checklist));
    const forced = new Set(['GET /api/users/{userId}/invoices', 'POST /api/orders', 'GET /health']);
    expect(approvedKeys(checklist, forced)).toEqual(['GET /health']);
  });

  it('filters by path or operation id and marks path parameters', () => {
    expect(filterOperations(listedOperations(checklist), 'SKU').map((e) => e.path)).toEqual([
      '/api/products/{sku}',
      '/api/products/{sku}/reviews',
    ]);
    expect(filterOperations(listedOperations(checklist), 'listStores')).toHaveLength(1);
    expect(pathParts('/api/products/{sku}/reviews')).toEqual([
      { text: '/api/products/', param: false },
      { text: '{sku}', param: true },
      { text: '/reviews', param: false },
    ]);
  });
});

describe('approval request in the run state', () => {
  it('opens on the request log and closes when the engine logs the answer', () => {
    const events = demoRunEvents({ startedAt: T0, openapi: true });
    const run = replayDemoRun({ runId: '9', startedAt: T0 }, events, 20_000);
    const openapi = openapiOf(run);
    expect(openapi.pending.map((request) => request.origin)).toEqual([API]);
    expect(openapi.documents[API]).toEqual({ source: '/openapi.json', operations: 16 });
    const answered = applyRunEvent(
      run,
      {
        type: 'log',
        level: 'info',
        message: `4 OpenAPI operation(s) of ${API} approved and stored`,
      },
      21_000,
    );
    expect(openapiOf(answered).pending).toEqual([]);
  });

  it('drops an open request when the run ends', () => {
    const events = demoRunEvents({ startedAt: T0, openapi: true });
    const run = replayDemoRun({ runId: '9', startedAt: T0 }, events);
    expect(openapiOf(run).pending).toEqual([]);
  });

  it('answers through the backend, which logs the stored outcome like the engine', async () => {
    const backend = createDemoBackend();
    const received: RunEventEnvelope[] = [];
    backend.onRunEvent((envelope) => received.push(envelope));
    expect(await backend.answerOpenApiApproval('9', API, ['GET /health'])).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(received.at(-1)?.event).toMatchObject({
      type: 'log',
      message: `1 OpenAPI operation(s) of ${API} approved and stored`,
    });
  });
});

describe('approval dialog', () => {
  const props = {
    serviceTag: 'api · reused',
    projectName: 'northwind-shop',
    busy: null,
    error: null,
    onApprove: () => undefined,
    onSkip: () => undefined,
  };

  it('lists GET operations with the parameterless ones checked and a live approve count', () => {
    const html = renderToStaticMarkup(
      <OpenApiApprovalDialog
        {...props}
        request={REQUEST}
        document={{ source: '/openapi.json', operations: 16 }}
      />,
    );
    expect(html).toContain('Choose which API operations Verdict may call');
    expect(html.match(/data-testid="openapi-operation"/g)).toHaveLength(11);
    expect(html.match(/data-checked="true"/g)).toHaveLength(4);
    expect(html).toContain('Approve 4 operations');
    expect(html).toContain('Skip OpenAPI');
    expect(html).toContain('Cannot run: a required parameter has no example or default');
    expect(html).toContain('northwind-shop');
    expect(html).not.toContain('POST');
  });

  it('offers only Continue without OpenAPI when no GET operation exists', () => {
    const html = renderToStaticMarkup(
      <OpenApiApprovalDialog
        {...props}
        request={{ origin: API, checklist: checklist.filter((entry) => entry.method !== 'GET') }}
      />,
    );
    expect(html).toContain('No GET operations to test');
    expect(html).toContain('Continue without OpenAPI');
    expect(html).not.toContain('Approve');
  });
});

describe('stored approvals in Settings', () => {
  it('lists approvals per project and origin, revokes one operation and forgets an origin', async () => {
    const store = createRunStore({ seed: demoSeed(T0) });
    const history = createDemoHistoryBackend(store);
    const rows = await loadApprovalRows(history);
    expect(rows.map((row) => [row.projectName, row.origin])).toEqual([
      ['northwind-shop', API],
      ['northwind-shop', 'http://localhost:8080'],
    ]);
    const first = rows[0];
    if (first === undefined) throw new Error('no approval');
    const revoked = await history.revokeOpenApiOperations(
      first.projectId,
      API,
      first.operations.filter((operation) => operation !== 'GET /api/cart'),
    );
    expect(revoked.operations).not.toContain('GET /api/cart');
    // Revoking never adds an operation: like the engine, a widened set is refused.
    await expect(
      history.revokeOpenApiOperations(first.projectId, API, [
        ...revoked.operations,
        'GET /api/admin',
      ]),
    ).rejects.toThrow(/stored approval/);
    expect(await history.clearOpenApiApproval(first.projectId, API)).toBe(true);
    expect((await loadApprovalRows(history)).map((row) => row.origin)).toEqual([
      'http://localhost:8080',
    ]);
  });
});
