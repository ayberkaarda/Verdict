import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FindingList, findingRows } from '../src/components/FindingList';
import { type ImageSlot, VisualBaselineCard } from '../src/components/VisualBaselineCard';
import { createDemoHistoryBackend } from '../src/dev/demo-history';
import { demoSeed } from '../src/dev/demo-run';
import { safeVisualImage } from '../src/engine/history-backend';
import { createRunStore } from '../src/engine/run-store';
import {
  changeRatio,
  isSizeMismatch,
  meterPosition,
  percentText,
  pngSize,
  visualPagePath,
} from '../src/ui/visual';

// Visual baselines (SPEC §9.5): visual findings belong to a page, open from the run's finding
// list, and their card shows the change with Keep / Approve, the approved and kept outcomes, a
// size mismatch and a first baseline.

/** 1×1 PNG. */
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const T0 = 1_700_000_000_000;

const ready = (size = { width: 1280, height: 800 }): ImageSlot => ({
  status: 'ready',
  src: `data:image/png;base64,${PNG_1X1}`,
  size,
});
const IMAGES = { baseline: ready(), candidate: ready(), diff: ready() };
const base = {
  pagePath: '/checkout',
  severity: 'low' as const,
  ratio: 0.034,
  runLabel: '#42',
  images: IMAGES,
  busy: false,
  error: null,
  onKeep: () => undefined,
  onApprove: () => undefined,
};

describe('visual helpers', () => {
  it('reads the PNG size without decoding and rejects non-PNG data', () => {
    expect(pngSize(PNG_1X1)).toEqual({ width: 1, height: 1 });
    expect(pngSize(btoa('not a png at all, just some text here....'))).toBeNull();
  });

  it('reads the changed share and the size mismatch from the finding', () => {
    expect(
      changeRatio({ title: 'Visual change on /checkout (3.4 % of pixels)', observations: [] }),
    ).toBeCloseTo(0.034);
    expect(
      isSizeMismatch({
        observations: [
          {
            text: 'The page renders at a different size than its approved baseline',
            evidenceIds: [],
          },
        ],
      }),
    ).toBe(true);
    expect(visualPagePath({ target: null, pageUrl: 'http://localhost:5173/cart?x=1' })).toBe(
      '/cart?x=1',
    );
  });

  it('places the meter piecewise so the 1 % band stays readable', () => {
    expect(meterPosition(0)).toBe(0);
    expect(meterPosition(0.01)).toBeCloseTo(0.12);
    expect(meterPosition(0.1)).toBeCloseTo(0.7);
    expect(meterPosition(0.5)).toBe(1);
    expect(meterPosition(0.034)).toBeGreaterThan(0.12);
    expect(meterPosition(0.034)).toBeLessThan(0.7);
    expect(percentText(0.034)).toBe('3.4%');
    expect(percentText(1)).toBe('100%');
  });
});

describe('visual image guard', () => {
  it('passes clean PNG base64 and drops anything else before it reaches a data URL', () => {
    const image = { mimeType: 'image/png' as const, base64: PNG_1X1, bytes: 70 };
    expect(safeVisualImage({ found: true, image }).image?.base64).toBe(PNG_1X1);
    expect(safeVisualImage({ found: true, image: { ...image, base64: '"><svg>' } })).toEqual({
      found: true,
      image: null,
    });
    expect(safeVisualImage({ found: false, image: null })).toEqual({ found: false, image: null });
  });
});

describe('visual baseline card', () => {
  it('shows a change with its meter, three images and both decisions', () => {
    const html = renderToStaticMarkup(
      <VisualBaselineCard {...base} kind="changed" decision={null} />,
    );
    expect(html).toContain('Visual change on /checkout');
    expect(html).toContain('Low');
    expect(html).toContain('data-testid="change-meter"');
    expect(html).toContain('34,816 of 1,024,000 px');
    expect(html.match(/<img /g)).toHaveLength(3);
    expect(html).toContain('Keep current baseline');
    expect(html).toContain('Approve as new baseline');
  });

  it('swaps the header after a decision and keeps the evidence', () => {
    const approved = renderToStaticMarkup(
      <VisualBaselineCard {...base} kind="changed" decision={{ kind: 'approved', at: T0 }} />,
    );
    expect(approved).toContain('Baseline approved · /checkout');
    expect(approved).toContain('not reported again');
    expect(approved).not.toContain('Keep current baseline');
    expect(approved.match(/<img /g)).toHaveLength(3);
    const kept = renderToStaticMarkup(
      <VisualBaselineCard {...base} kind="changed" decision={{ kind: 'kept' }} />,
    );
    expect(kept).toContain('Current baseline kept');
    expect(kept).toContain('reported again');
  });

  it('draws both sizes for a size mismatch and counts it as fully changed', () => {
    const html = renderToStaticMarkup(
      <VisualBaselineCard
        {...base}
        kind="mismatch"
        severity="medium"
        ratio={1}
        images={{ ...IMAGES, candidate: ready({ width: 1280, height: 1184 }) }}
        decision={null}
      />,
    );
    expect(html).toContain('Size changed · /checkout');
    expect(html).toContain('Medium');
    expect(html).toContain('data-testid="size-outlines"');
    expect(html).toContain('1280 × 1184');
    expect(html).toContain('counts as fully changed');
  });

  it('shows a first baseline without actions', () => {
    const html = renderToStaticMarkup(
      <VisualBaselineCard {...base} kind="first" decision={null} />,
    );
    expect(html).toContain('Baseline created · /checkout');
    expect(html).toContain('First run');
    expect(html).not.toContain('Approve as new baseline');
  });
});

describe('visual findings in the run', () => {
  it('lists page-owned visual findings as openable rows', async () => {
    const store = createRunStore({ seed: demoSeed(T0) });
    const history = createDemoHistoryBackend(store);
    const stored = await history.listFindings('42');
    const visual = stored.filter((finding) => finding.source === 'visual');
    expect(visual.map((finding) => finding.resultId)).toEqual([null, null]);
    const rows = findingRows([], stored);
    const html = renderToStaticMarkup(
      <FindingList rows={rows} onOpen={() => undefined} onOpenFinding={() => undefined} />,
    );
    expect(html.match(/data-testid="open-page-finding"/g)).toHaveLength(2);
    const withoutHandler = renderToStaticMarkup(
      <FindingList rows={rows} onOpen={() => undefined} />,
    );
    expect(withoutHandler).not.toContain('open-page-finding');
  });

  it('serves the images and approves only a finding of the run on screen', async () => {
    const store = createRunStore({ seed: demoSeed(T0) });
    const history = createDemoHistoryBackend(store);
    expect((await history.visualImage('42', 'f-visual-checkout', 'diff')).image).not.toBeNull();
    expect((await history.visualImage('42', 'f-visual-orders', 'diff')).image).toBeNull();
    // A finding outside the requested run is not found.
    expect(await history.visualImage('41', 'f-visual-checkout', 'baseline')).toEqual({
      found: false,
      image: null,
    });
    expect(await history.approveVisual('42', 'f-visual-checkout')).toMatchObject({ ok: true });
    expect(await history.approveVisual('41', 'f-visual-checkout')).toMatchObject({ ok: false });
  });
});
