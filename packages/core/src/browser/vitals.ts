import type { BrowserContext, Page } from 'playwright';

// VitalsCollector (SPEC §9.3): a PerformanceObserver injected with `addInitScript` collects LCP
// and CLS; TTFB comes from navigation timing. Values are indicative only ("dev server"); a
// metric the browser does not report is `null`, never a guessed zero.

export interface Vitals {
  readonly lcpMs: number | null;
  readonly cls: number | null;
  readonly ttfbMs: number | null;
}

const STORE = '__verdictVitals';

// Kept as a string: core compiles without DOM typings, and the script runs in the page.
const INIT_SCRIPT = `(() => {
  if (window.top !== window) return;
  const store = { lcp: null, cls: null };
  Object.defineProperty(window, '${STORE}', { value: store, configurable: false });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        store.lcp = entry.renderTime || entry.loadTime || entry.startTime;
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) store.cls = (store.cls || 0) + entry.value;
      }
    }).observe({ type: 'layout-shift', buffered: true });
    store.cls = 0;
  } catch {}
})();`;

const READ_SCRIPT = `(() => {
  const store = window['${STORE}'] || { lcp: null, cls: null };
  const nav = performance.getEntriesByType('navigation')[0];
  const ttfb = nav && nav.responseStart > 0 ? nav.responseStart - nav.startTime : null;
  return { lcp: store.lcp, cls: store.cls, ttfb };
})()`;

/** Installs the collector on every page of `context`; call before the first page is created. */
export async function installVitalsCollector(context: BrowserContext): Promise<void> {
  await context.addInitScript({ content: INIT_SCRIPT });
}

function metric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value * 1000) / 1000
    : null;
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : null;
}

/** Reads the collected values; all `null` when the page cannot be evaluated. */
export async function readVitals(page: Page): Promise<Vitals> {
  try {
    const raw = await page.evaluate<unknown>(READ_SCRIPT);
    const lcp = metric(field(raw, 'lcp'));
    const ttfb = metric(field(raw, 'ttfb'));
    return {
      lcpMs: lcp === null || lcp === 0 ? null : Math.round(lcp),
      cls: metric(field(raw, 'cls')),
      ttfbMs: ttfb === null ? null : Math.round(ttfb),
    };
  } catch {
    return { lcpMs: null, cls: null, ttfbMs: null };
  }
}
