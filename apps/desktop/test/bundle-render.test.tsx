import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ObservationsPanel, PatchPanel } from '../src/components/BundlePanels';
import {
  EvidenceViewer,
  MAX_LINE_CHARS,
  PAGE_LINES,
  visibleLines,
} from '../src/components/EvidenceViewer';
import { FindingList, findingRows } from '../src/components/FindingList';
import { HealBanner } from '../src/components/HealBanner';
import { shownTest } from '../src/components/TestTable';
import type { BundleFinding, EvidenceIndexEntry } from '../src/engine/history-types';

const INJECTED = '<img src=x onerror=alert(1)><script>alert(2)</script>';

function finding(extra: Partial<BundleFinding> = {}): BundleFinding {
  return {
    id: 'f1',
    resultId: 'r1',
    pageId: null,
    source: 'llm',
    severity: 'high',
    confidence: 0.7,
    category: 'backend',
    title: 'Orders fail',
    observations: [{ text: INJECTED, evidenceIds: ['e1', 'console#9'] }],
    hypothesis: INJECTED,
    recommendation: '',
    reproductionSteps: [],
    patchStatus: 'none',
    hasPatch: false,
    files: [],
    ruleId: null,
    target: null,
    specSlug: null,
    pageUrl: null,
    patch: null,
    critic: null,
    ...extra,
  };
}

const ENTRY: EvidenceIndexEntry = {
  id: 'e1',
  kind: 'stderr',
  ownerKind: 'result',
  ownerId: 'r1',
  storage: 'file',
  name: 'results/r1/api-stderr.log',
  bytes: 10,
  available: true,
};

const noop = () => undefined;

describe('page-derived text is rendered as text', () => {
  it('escapes markup in observations and keeps uncited ids as plain chips', () => {
    const html = renderToStaticMarkup(
      <ObservationsPanel
        finding={finding()}
        locations={{ status: 'unknown' }}
        evidence={new Map([[ENTRY.id, ENTRY]])}
        onOpenEvidence={noop}
      />,
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;');
    expect(html).toContain('api-stderr');
    expect(html).toContain('console#9');
    expect(html).toContain('Service log');
  });

  it('caps long logs and long lines', () => {
    const text = Array.from({ length: 3000 }, (_, index) => `line ${String(index)}`).join('\n');
    expect(visibleLines(text, PAGE_LINES)).toMatchObject({ total: 3000 });
    expect(visibleLines(text, PAGE_LINES).lines).toHaveLength(PAGE_LINES);
    expect(visibleLines('x'.repeat(MAX_LINE_CHARS + 50), 10).lines[0]?.length).toBe(
      MAX_LINE_CHARS + 2,
    );
    const html = renderToStaticMarkup(
      <EvidenceViewer
        content={{
          status: 'ready',
          data: {
            ok: true,
            evidenceId: 'e1',
            kind: 'stderr',
            content: { type: 'text', text: `${INJECTED}\n${text}`, truncated: true, bytes: 1 },
          },
        }}
      />,
    );
    expect(html).toContain('Showing 400 of 3001 lines');
    expect(html).toContain('cut at the size cap');
    expect(html).not.toContain('<script>');
  });

  it('explains every evidence refusal instead of showing content', () => {
    const html = renderToStaticMarkup(
      <EvidenceViewer
        content={{
          status: 'ready',
          data: { ok: false, code: 'too_large', message: 'Too large to show.' },
        }}
      />,
    );
    expect(html).toContain('Too large to show.');
  });
});

describe('patch states', () => {
  it('shows the reason for a rejected patch and no diff', () => {
    const html = renderToStaticMarkup(
      <PatchPanel
        finding={finding({
          patchStatus: 'rejected',
          critic: {
            patchReason: 'Header path outside the workspace',
            files: [],
            droppedFiles: 1,
            droppedObservations: 0,
            confidence: { original: null, final: null, adjustments: [] },
          },
        })}
      />,
    );
    expect(html).toContain('data-status="rejected"');
    expect(html).toContain('Header path outside the workspace');
    expect(html).not.toContain('data-testid="diff-view"');
    expect(html).not.toContain('Copy patch');
  });

  it('shows the diff and Copy patch for a patch that applies', () => {
    const html = renderToStaticMarkup(
      <PatchPanel
        finding={finding({
          patchStatus: 'applies',
          hasPatch: true,
          patch: '--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n',
        })}
      />,
    );
    expect(html).toContain('Applies cleanly');
    expect(html).toContain('data-testid="diff-view"');
    expect(html).toContain('Copy patch');
  });
});

describe('heals and test rows', () => {
  it('names the old and the new locator in the heal banner', () => {
    const html = renderToStaticMarkup(
      <HealBanner
        heal={{
          step: 5,
          oldLocator: "getByRole('button', { name: 'Checkout' })",
          newLocator: "getByTestId('cart-checkout')",
          matched: ['data-testid', 'role button'],
          nextRevision: 4,
          stale: false,
        }}
        busy={null}
        error={null}
        onApprove={noop}
        onReject={noop}
      />,
    );
    expect(html).toContain('Locator healed at step 5');
    expect(html).toContain('getByTestId(&#x27;cart-checkout&#x27;)');
    expect(html).toContain('Approve as rev 4');
    expect(html).toContain('Matched by data-testid and role button.');
  });

  it('labels a passed-with-heal row and a flaky row', () => {
    const healed = shownTest({ id: 'a', title: 'A', state: 'passed', heal: 'pending' }, undefined);
    expect(healed.status).toBe('healed');
    expect(healed.note?.text).toBe('passed with heal (pending approval)');
    const flaky = shownTest({ id: 'b', title: 'B', state: 'flaky', attempts: 2 }, undefined);
    expect(flaky.note?.text).toBe('failed once, passed on retry · 2 attempts');
  });

  it('lists findings with their source and location, most severe first', () => {
    const rows = findingRows(
      [
        {
          id: 'a',
          severity: 'low',
          title: 'Flaky',
          target: null,
          source: 'runner',
          resultId: 'r1',
        },
        {
          id: 'b',
          severity: 'high',
          title: 'Orders',
          target: '/o',
          source: 'llm',
          resultId: 'r2',
          location: 'unknown',
        },
        {
          id: 'c',
          severity: 'high',
          title: 'Hydration',
          target: '/c',
          source: 'catalog',
          resultId: 'r3',
          location: 'a.tsx:1:2',
        },
      ],
      undefined,
    );
    expect(rows.map((row) => row.id)).toEqual(['b', 'c', 'a']);
    const html = renderToStaticMarkup(<FindingList rows={rows} onOpen={noop} />);
    expect(html).toContain('location unknown');
    expect(html).toContain('a.tsx:1:2');
    expect(html).toContain('data-source="catalog"');
    expect(html).toContain('data-source="runner"');
  });
});
