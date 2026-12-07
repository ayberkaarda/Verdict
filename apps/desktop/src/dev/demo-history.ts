/**
 * Development-only history backend for the headless preview and the tests: answers the
 * `engine.runs.*`, `engine.findings.list`, `engine.bundle.get`, `engine.evidence.read` and
 * `engine.heals.*` methods from the runs in the renderer's run store (the seeded History and the
 * demo run), enriched with recorded failure bundles. Not used inside the desktop shell.
 */
import type { StoreApi } from 'zustand/vanilla';
import type { HistoryBackend } from '../engine/history-backend';
import type {
  ActionHistoryEntryInfo,
  BundleFinding,
  BundleLocations,
  BundleStep,
  EvidenceIndexEntry,
  EvidenceReadResult,
  FailureBundle,
  FindingInfo,
  OpenApiApprovalInfo,
  HistoryDiff,
  HistoryDiffEntry,
  PendingHealInfo,
  RunDetail,
  RunExport,
  RunListItem,
  RunResultInfo,
  RunSpecOutcome,
  ScreenshotOutline,
} from '../engine/history-types';
import type { FindingSummary } from '../engine/run-events';
import type { RunState, TestRow } from '../engine/run-state';
import type { RunStoreState } from '../engine/run-store';
import { listItemFromRunState } from '../ui/history-view';
import { DEMO_SPEC, demoResultId } from './demo-run';
import { DEMO_PROBE_EXCHANGES } from './demo-probes';
import { demoSecurityInfo } from './demo-security';
import {
  CHECKOUT_OUTLINES,
  checkoutDiffSvg,
  checkoutSvg,
  checkoutVisualSvg,
  pageSvg,
  svgToPngBase64,
  tallPageSvg,
} from './demo-screens';

export const DEMO_PROJECT_ID = 'northwind-shop';
const ORIGINS = ['http://localhost:5173', 'http://localhost:3001'];

type Json = BundleStep['step'];
type Step = Record<string, Json>;

const role = (name: string, kind = 'button'): Json => ({ by: 'role', role: kind, name });
const label = (text: string): Json => ({ by: 'label', text });

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** The revision each spec had when the history starts; heals and edits move them on. */
const BASE_REVISION: Record<string, number> = {
  [DEMO_SPEC.guestOrder]: 3,
  [DEMO_SPEC.proceed]: 2,
  [DEMO_SPEC.quantity]: 2,
  'Auth › sign in with email': 2,
};

const OLD_CHECKOUT = role('Checkout');
const NEW_CHECKOUT: Json = { by: 'testid', id: 'cart-checkout' };

/** The recorded steps of a spec, by title; smoke specs follow one template. */
function stepsOf(title: string): Step[] {
  switch (title) {
    case DEMO_SPEC.guestOrder:
      return [
        { action: 'goto', path: '/products' },
        { action: 'click', target: role('Linen Overshirt', 'link') },
        { action: 'click', target: role('Add to cart') },
        { action: 'goto', path: '/cart' },
        { action: 'click', target: OLD_CHECKOUT },
        { action: 'fill', target: label('Email'), value: 'guest@example.test' },
        { action: 'fill', target: label('Street address'), value: '12 Harbour Lane' },
        { action: 'click', target: role('Place order') },
        { action: 'expect_url', pattern: '/order/confirmed' },
      ];
    case DEMO_SPEC.proceed:
      return [
        { action: 'goto', path: '/products/linen-overshirt' },
        { action: 'click', target: role('Add to cart') },
        { action: 'goto', path: '/cart' },
        { action: 'click', target: OLD_CHECKOUT },
        { action: 'expect_url', pattern: '/checkout' },
      ];
    case DEMO_SPEC.quantity:
      return [
        { action: 'goto', path: '/cart' },
        { action: 'click', target: role('Increase quantity') },
        { action: 'expect_text', target: label('Quantity'), text: '2' },
      ];
    case DEMO_SPEC.emptySearch:
      return [
        { action: 'goto', path: '/search' },
        { action: 'fill', target: { by: 'placeholder', text: 'Search products' }, value: 'zzzz' },
        { action: 'press', key: 'Enter' },
        { action: 'expect_visible', target: { by: 'text', text: 'No products match' } },
      ];
    default: {
      const path = title.startsWith('Smoke › ') ? title.slice('Smoke › '.length) : '/';
      if (title.startsWith('Smoke › ')) {
        return [
          { action: 'goto', path },
          { action: 'expect_document_status', min: 200, max: 299 },
          { action: 'expect_no_page_errors', windowMs: 0 },
          { action: 'expect_no_console_errors', windowMs: 0 },
          { action: 'expect_no_server_errors', windowMs: 500 },
        ];
      }
      return [
        { action: 'goto', path: '/' },
        { action: 'click', target: role(title.split(' › ')[1] ?? title, 'link') },
        { action: 'expect_visible', target: { by: 'role', role: 'heading' } },
      ];
    }
  }
}

/** The page a generated spec ends on, for its screenshot caption. */
const FINAL_PATH: Record<string, string> = {
  [DEMO_SPEC.proceed]: '/checkout',
  [DEMO_SPEC.quantity]: '/cart',
  [DEMO_SPEC.emptySearch]: '/search',
};

const STEP_MS: Record<string, readonly number[]> = {
  [DEMO_SPEC.guestOrder]: [640, 310, 280, 520, 420, 120, 180, 230, 5000],
};

/** Where a failed result stopped, by title (the smoke steps follow the defect). */
function failedStepOf(row: TestRow): number | null {
  if (row.state !== 'failed' && row.state !== 'timeout') {
    return null;
  }
  if (row.title === DEMO_SPEC.guestOrder) {
    return 8;
  }
  if (row.title === DEMO_SPEC.emptySearch) {
    return 3;
  }
  const message = row.message ?? '';
  return message.startsWith('expect_document_status')
    ? 1
    : message.startsWith('expect_no_page_errors')
      ? 2
      : message.startsWith('expect_no_server_errors')
        ? 4
        : stepsOf(row.title).length - 1;
}

interface Decision {
  at: number;
  action: 'approve' | 'reject';
}

interface DemoSpec {
  specId: string;
  baseRevision: number;
}

function specOf(row: TestRow): DemoSpec {
  return {
    specId: `spec-${slugify(row.title)}`,
    baseRevision: BASE_REVISION[row.title] ?? 1,
  };
}

const CHECKOUT_ERROR =
  'Timed out after 5000 ms waiting for URL /order/confirmed.\nPage stayed on /checkout.';

const GUEST_PATCH = `--- a/apps/api/src/orders/totals.ts
+++ b/apps/api/src/orders/totals.ts
@@ -38,9 +38,10 @@ export function calculateTotals(cart: Cart, shipping?: ShippingOption): Totals {
   const subtotal = cart.items.reduce(
     (sum, item) => sum + item.price.amount * item.quantity,
     0,
   );
-  const shippingCost = shipping.amount;
+  // A guest has no saved shipping option until the address step has completed.
+  const shippingCost = shipping?.amount ?? DEFAULT_SHIPPING.amount;
   const total = subtotal + shippingCost;

   return { subtotal, shipping: shippingCost, total };
 }
`;

const FOOTER_PATCH = `--- a/apps/web/src/components/Footer.tsx
+++ b/apps/web/src/components/Footer.tsx
@@ -21,7 +21,7 @@ export function Footer() {
       <nav aria-label="Company">
         <Link to="/about">About</Link>
-        <Link to="/about/team">Team</Link>
+        <Link to="/about#team">Team</Link>
         <Link to="/journal">Journal</Link>
       </nav>
`;

function makeFinding(
  base: Pick<FindingInfo, 'id' | 'source' | 'severity' | 'confidence' | 'category' | 'title'> &
    Partial<BundleFinding>,
): BundleFinding {
  return {
    resultId: null,
    pageId: null,
    observations: [],
    hypothesis: '',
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
    ...base,
  };
}

interface BundleParts {
  evidence: EvidenceIndexEntry[];
  findings: BundleFinding[];
  locations: BundleLocations;
  screenshot: { key: string; svg: string; urlPath: string; outlines: ScreenshotOutline[] };
}

function evidenceEntry(
  resultId: string,
  key: string,
  kind: EvidenceIndexEntry['kind'],
  name: string,
  bytes: number,
): EvidenceIndexEntry {
  return {
    id: `${resultId}--${key}`,
    kind,
    ownerKind: 'result',
    ownerId: resultId,
    storage: 'file',
    name: `results/${resultId}/${name}`,
    bytes,
    available: true,
  };
}

/** The demo's api stderr: a long log with the logged exception at line 118. */
export function apiStderr(): string {
  const lines: string[] = [];
  const routes = [
    'GET /api/products 200',
    'GET /api/cart 200',
    'GET /api/products/linen-overshirt 200',
    'POST /api/cart/items 201',
  ];
  for (let index = 1; index <= 2400; index += 1) {
    if (index === 118) {
      lines.push(
        "[api] 14:34:07.412 TypeError: Cannot read properties of undefined (reading 'amount')",
        '    at calculateTotals (apps/api/src/orders/totals.ts:42:31)',
        '    at createOrder (apps/api/src/orders/service.ts:77:18)',
        '    at async POST /api/orders (apps/api/src/routes/orders.ts:24:5)',
        '[api] 14:34:07.413 POST /api/orders 500 9ms',
      );
      continue;
    }
    const second = String(Math.floor(index / 40) % 60).padStart(2, '0');
    const route = routes[index % routes.length] ?? routes[0];
    lines.push(
      `[api] 14:${String(30 + Math.floor(index / 2400))}:${second}.${String((index * 37) % 1000).padStart(3, '0')} ${route ?? ''} ${String(4 + (index % 17))}ms`,
    );
  }
  return `${lines.join('\n')}\n`;
}

const TEXT: Record<string, () => string> = {
  net14: () =>
    JSON.stringify(
      {
        method: 'POST',
        url: 'http://localhost:3001/api/orders',
        status: 500,
        statusText: 'Internal Server Error',
        durationMs: 9,
        requestBody: { email: 'guest@example.test', items: [{ sku: 'LIN-OVR-M', quantity: 1 }] },
        responseBody: '{"error":"Internal Server Error"}',
      },
      null,
      2,
    ),
  net13: () =>
    JSON.stringify(
      { method: 'GET', url: 'http://localhost:3001/api/cart', status: 200, durationMs: 6 },
      null,
      2,
    ),
  stderr: apiStderr,
  console3: () =>
    [
      'error · http://localhost:5173/checkout',
      'Uncaught (in promise) Error: Request failed with status code 500',
      '    at submitOrder (apps/web/app/checkout/actions.ts:31:11)',
      '    at async onSubmit (apps/web/app/checkout/CheckoutForm.tsx:88:7)',
    ].join('\n'),
  stack1: () =>
    [
      'server · correlated with POST /api/orders 500 (the only stack within ±2 s)',
      '  apps/api/src/orders/totals.ts:42:31  calculateTotals',
      '  apps/api/src/orders/service.ts:77:18  createOrder',
      'browser · mapped through /assets/checkout-8f2c1a.js.map',
      '  apps/web/app/checkout/actions.ts:31:11  submitOrder',
    ].join('\n'),
  aria: () =>
    [
      '- banner:',
      '  - link "NORTHWIND"',
      '  - link "Cart (1)"',
      '- main:',
      '  - heading "Checkout" [level=1]',
      '  - textbox "Email": guest@example.test',
      '  - textbox "Street address": 12 Harbour Lane',
      '  - region "Order summary":',
      '    - text "Linen Overshirt × 1 £68.00"',
      '    - button "Place order"',
      '  - alert: Something went wrong. Please try again.',
      '  - text: "<img src=x onerror=alert(1)> review text is shown as text"',
    ].join('\n'),
  hydration: () =>
    [
      'pageerror · http://localhost:5173/checkout',
      'Error: Hydration failed because the server-rendered HTML did not match the client.',
      '    at throwOnHydrationMismatch (react-dom.development.js:12507:9)',
      '    at Checkout (apps/web/src/pages/Checkout.tsx:58:9)',
    ].join('\n'),
  orders: () =>
    JSON.stringify(
      {
        method: 'GET',
        url: 'http://localhost:3001/api/orders',
        status: 500,
        responseBody: 'Internal Server Error',
        note: 'No stack was logged to stderr within ±2 s of this response.',
      },
      null,
      2,
    ),
  doc404: () =>
    JSON.stringify(
      { method: 'GET', url: 'http://localhost:5173/about/team', status: 404, referrer: '/about' },
      null,
      2,
    ),
  attempt1: () =>
    [
      'attempt 1 · failed at step 3 (expect_text)',
      'expect_text: quantity stayed 1 after 2000 ms',
      'attempt 2 · passed in a fresh browser context (1.4 s)',
    ].join('\n'),
  search: () =>
    JSON.stringify(
      {
        method: 'GET',
        url: 'http://localhost:3001/api/search?q=zzzz',
        status: 200,
        durationMs: 5200,
      },
      null,
      2,
    ),
};

/** Evidence, findings and the screenshot of a result, by what it recorded. */
function bundleParts(run: RunState, row: TestRow, resultId: string): BundleParts {
  const entry = (key: string, kind: EvidenceIndexEntry['kind'], name: string, bytes: number) =>
    evidenceEntry(resultId, key, kind, name, bytes);
  const id = (key: string) => `${resultId}--${key}`;
  const path = row.title.startsWith('Smoke › ')
    ? row.title.slice('Smoke › '.length)
    : (FINAL_PATH[row.title] ?? '/');
  const ownFindings = run.findings.filter((finding) => finding.resultId === resultId);
  const smokeShot = (notice?: { text: string; tone: 'error' | 'info' }) => ({
    key: 'shot',
    svg: pageSvg(path, notice),
    urlPath: path,
    outlines: [],
  });

  if (row.title === DEMO_SPEC.guestOrder && (row.state === 'failed' || row.state === 'timeout')) {
    const llm = ownFindings.find((finding) => finding.source === 'llm');
    return {
      evidence: [
        entry('shot', 'screenshot', 'step-9.png', 184_220),
        entry('net14', 'http_response', 'network-14.json', 412),
        entry('net13', 'http_response', 'network-13.json', 188),
        entry('stderr', 'stderr', 'api-stderr.log', 141_806),
        entry('console3', 'console', 'console-3.json', 236),
        entry('stack1', 'stack', 'source-map.txt', 311),
        entry('aria', 'aria_snapshot', 'aria-snapshot.yml', 498),
      ],
      locations: {
        status: 'mapped',
        items: [
          {
            file: 'apps/api/src/orders/totals.ts',
            line: 42,
            column: 31,
            source: 'server',
            evidenceId: id('stderr'),
          },
          {
            file: 'apps/web/app/checkout/actions.ts',
            line: 31,
            column: 11,
            source: 'browser',
            evidenceId: id('console3'),
          },
        ],
      },
      screenshot: {
        key: 'shot',
        svg: checkoutSvg(),
        urlPath: '/checkout',
        outlines: CHECKOUT_OUTLINES,
      },
      findings: [
        makeFinding({
          id: llm?.id ?? `f-guest-${row.id}`,
          resultId,
          source: 'llm',
          severity: 'high',
          confidence: 0.78,
          category: 'backend',
          title: llm?.title ?? 'POST /api/orders returns 500 for guest checkout',
          target: '/checkout',
          specSlug: row.id,
          observations: [
            {
              text: 'POST /api/orders returned 500 Internal Server Error after “Place order”.',
              evidenceIds: [id('net14'), id('stderr')],
            },
            {
              text: "TypeError: Cannot read properties of undefined (reading 'amount') at calculateTotals (apps/api/src/orders/totals.ts:42:31)",
              evidenceIds: [id('stderr'), id('stack1')],
            },
            {
              text: 'Uncaught (in promise) Error: Request failed with status code 500 at submitOrder (apps/web/app/checkout/actions.ts:31)',
              evidenceIds: [id('console3'), id('stack1')],
            },
            {
              text: 'The page stays on /checkout and shows the toast “Something went wrong”. No navigation to /order/confirmed.',
              evidenceIds: [id('shot'), id('aria')],
            },
          ],
          hypothesis:
            'calculateTotals reads shipping.amount, but a guest has no saved shipping option when the order is placed, so the API throws and answers 500. The checkout page catches the rejected request, shows the generic toast and never navigates to the confirmation page.',
          recommendation:
            'Fall back to the default shipping option in calculateTotals when none is selected, or reject the order with a 400 that names the missing field. Add an API test that places a guest order without a saved shipping option.',
          reproductionSteps: [
            'Add “Linen Overshirt” to the cart as a guest',
            'Open /checkout and fill in email and street address',
            'Press “Place order”',
            'POST /api/orders answers 500 and the page stays on /checkout',
          ],
          patchStatus: 'applies',
          hasPatch: true,
          patch: GUEST_PATCH,
          files: ['apps/api/src/orders/totals.ts'],
          critic: {
            patchReason: null,
            files: [
              { file: 'apps/api/src/orders/totals.ts', status: 'applies', reason: null, hunks: 1 },
            ],
            droppedFiles: 0,
            droppedObservations: 1,
            confidence: {
              original: 0.78,
              final: 0.78,
              adjustments: [
                'One observation cited console#9, which is not in the bundle: dropped.',
              ],
            },
          },
        }),
      ],
    };
  }

  if (row.title === DEMO_SPEC.quantity && row.state === 'flaky') {
    const runner = ownFindings.find((finding) => finding.source === 'runner');
    return {
      evidence: [
        entry('shot', 'screenshot', 'attempt-1.png', 96_400),
        entry('attempt1', 'console', 'attempts.log', 164),
      ],
      locations: { status: 'unknown' },
      screenshot: smokeShot(),
      findings: [
        makeFinding({
          id: runner?.id ?? `f-flaky-${row.id}`,
          resultId,
          source: 'runner',
          severity: 'low',
          confidence: 1,
          category: 'flaky',
          title: `Flaky test: ${row.title}`,
          specSlug: row.id,
          observations: [
            {
              text: 'Attempt 1 failed at step 3 (expect_text): quantity stayed 1 after 2000 ms. Attempt 2 passed in a fresh browser context.',
              evidenceIds: [id('attempt1'), id('shot')],
            },
          ],
          hypothesis:
            'The quantity update depends on timing: the first attempt read the field before the cart request had settled.',
          recommendation:
            'Wait for the cart update to finish (or for the quantity text to change) before asserting, and check the cart endpoint for slow responses.',
          reproductionSteps: [
            'Open /cart with one item',
            'Press “Increase quantity” twice quickly',
          ],
        }),
      ],
    };
  }

  if (row.title === DEMO_SPEC.emptySearch && row.state === 'failed') {
    return {
      evidence: [
        entry('shot', 'screenshot', 'step-4.png', 88_100),
        entry('search', 'http_response', 'network-6.json', 120),
      ],
      locations: { status: 'unknown' },
      screenshot: smokeShot({ text: 'Searching…', tone: 'info' }),
      findings: [],
    };
  }

  const finding = ownFindings[0];
  if (finding?.id === 'f-checkout') {
    return {
      evidence: [
        entry('shot', 'screenshot', 'step-3.png', 120_330),
        entry('hydration', 'page_error', 'page-error-1.txt', 244),
      ],
      locations: {
        status: 'mapped',
        items: [
          {
            file: 'apps/web/src/pages/Checkout.tsx',
            line: 58,
            column: 9,
            source: 'browser',
            evidenceId: id('hydration'),
          },
        ],
      },
      screenshot: smokeShot({
        text: 'Hydration failed: the server-rendered HTML did not match the client.',
        tone: 'error',
      }),
      findings: [
        makeFinding({
          id: finding.id,
          resultId,
          source: 'catalog',
          ruleId: 'hydration-mismatch',
          severity: 'high',
          confidence: 0.9,
          category: 'frontend',
          title: finding.title,
          target: '/checkout',
          specSlug: row.id,
          observations: [
            {
              text: 'Hydration failed because the server-rendered HTML did not match the client.',
              evidenceIds: [id('hydration')],
            },
          ],
          hypothesis:
            'Known failure “hydration mismatch”: the checkout renders a value on the server that differs on the client, for example a date or a value read from localStorage.',
          recommendation:
            'Render the differing value only after mount (useEffect) or make the server and client agree on it.',
          reproductionSteps: ['Open /checkout with a fresh session'],
        }),
      ],
    };
  }
  if (finding?.id === 'f-orders') {
    return {
      evidence: [
        entry('shot', 'screenshot', 'step-5.png', 102_870),
        entry('orders', 'http_response', 'network-3.json', 201),
      ],
      locations: { status: 'unknown' },
      screenshot: smokeShot({ text: 'We could not load your orders.', tone: 'error' }),
      findings: [
        makeFinding({
          id: finding.id,
          resultId,
          source: 'llm',
          severity: 'high',
          confidence: 0.4,
          category: 'backend',
          title: finding.title,
          target: '/account/orders',
          specSlug: row.id,
          observations: [
            {
              text: 'GET /api/orders answered 500 with the body “Internal Server Error”.',
              evidenceIds: [id('orders')],
            },
            { text: 'The page shows “We could not load your orders.”', evidenceIds: [id('shot')] },
          ],
          hypothesis:
            'The orders endpoint fails for a signed-out visitor. No stack was logged, so the failing code could not be located.',
          recommendation:
            'Log the exception in the orders handler (or answer 401 for a signed-out visitor) and run again; with a logged stack the next run can name the file and line.',
          reproductionSteps: ['Open /account/orders without signing in'],
          patchStatus: 'rejected',
          critic: {
            patchReason:
              'The patch header names ../server/orders.ts, which resolves outside the workspace.',
            files: [
              { file: null, status: 'rejected', reason: 'Path outside the workspace', hunks: 1 },
            ],
            droppedFiles: 1,
            droppedObservations: 0,
            confidence: {
              original: 0.7,
              final: 0.4,
              adjustments: ['Patch rejected: −0.2', 'Every affected file dropped: −0.1'],
            },
          },
        }),
      ],
    };
  }
  if (finding?.id === 'f-team') {
    return {
      evidence: [
        entry('shot', 'screenshot', 'step-2.png', 64_020),
        entry('doc404', 'http_response', 'document.json', 98),
      ],
      locations: { status: 'unknown' },
      screenshot: smokeShot({ text: '404 · Page not found', tone: 'info' }),
      findings: [
        makeFinding({
          id: finding.id,
          resultId,
          source: 'llm',
          severity: 'medium',
          confidence: 0.52,
          category: 'functional',
          title: finding.title,
          target: '/about/team',
          specSlug: row.id,
          observations: [
            {
              text: 'The document /about/team answered 404; it is linked from the footer of /about.',
              evidenceIds: [id('doc404')],
            },
          ],
          hypothesis:
            'The footer links to a page that was removed when the team section moved into /about.',
          recommendation:
            'Point the footer link at the team section of /about, or restore the page.',
          reproductionSteps: ['Open /about', 'Follow “Team” in the footer'],
          patchStatus: 'does_not_apply',
          hasPatch: true,
          patch: FOOTER_PATCH,
          files: ['apps/web/src/components/Footer.tsx'],
          critic: {
            patchReason: null,
            files: [
              {
                file: 'apps/web/src/components/Footer.tsx',
                status: 'does_not_apply',
                reason: 'Hunk 1 does not match line 23',
                hunks: 1,
              },
            ],
            droppedFiles: 0,
            droppedObservations: 0,
            confidence: {
              original: 0.72,
              final: 0.52,
              adjustments: ['Patch does not apply: −0.2'],
            },
          },
        }),
      ],
    };
  }
  return {
    evidence: [entry('shot', 'screenshot', 'final.png', 90_500)],
    locations: { status: 'unknown' },
    screenshot: smokeShot(),
    findings: [],
  };
}

function screenshotSize(): { width: number; height: number } {
  return { width: 1280, height: 800 };
}

const DIFF_KEYS = ['fixed', 'newFailures', 'stillFailing', 'newlyFlaky'] as const;

function isFailure(status: RunSpecOutcome['status'] | undefined): boolean {
  return status === 'failed' || status === 'timeout';
}

/** The History diff rules (SPEC §3.4) over two runs' results, by spec id. */
export function diffResults(
  beforeRunId: string,
  before: readonly RunResultInfo[],
  afterRunId: string,
  after: readonly RunResultInfo[],
): HistoryDiff {
  const outcome = (result: RunResultInfo | undefined): RunSpecOutcome | null =>
    result === undefined
      ? null
      : {
          resultId: result.id,
          specRevisionId: result.revisionId,
          revision: result.revision,
          status: result.status,
          healed: result.healed,
        };
  const beforeBySpec = new Map(before.map((result) => [result.specId, result]));
  const afterBySpec = new Map(after.map((result) => [result.specId, result]));
  const diff: HistoryDiff = {
    beforeRunId,
    afterRunId,
    fixed: [],
    newFailures: [],
    stillFailing: [],
    newlyFlaky: [],
  };
  const specs = new Set([...beforeBySpec.keys(), ...afterBySpec.keys()]);
  for (const specId of specs) {
    const was = beforeBySpec.get(specId);
    const now = afterBySpec.get(specId);
    const entry: HistoryDiffEntry = {
      specId,
      slug: now?.slug ?? was?.slug ?? specId,
      before: outcome(was),
      after: outcome(now),
    };
    if (isFailure(now?.status)) {
      (isFailure(was?.status) ? diff.stillFailing : diff.newFailures).push(entry);
    } else if (isFailure(was?.status) && (now?.status === 'passed' || now?.status === 'flaky')) {
      diff.fixed.push(entry);
    }
    if (now?.status === 'flaky' && was?.status !== 'flaky') {
      diff.newlyFlaky.push(entry);
    }
  }
  for (const key of DIFF_KEYS) {
    diff[key].sort((a, b) => a.slug.localeCompare(b.slug));
  }
  return diff;
}

const SOURCE_ORDER: Record<FindingSummary['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/** The full stored form of a demo visual finding (SPEC §9.5). */
function visualFinding(finding: FindingSummary): BundleFinding {
  const path = finding.target ?? '/';
  const resized = finding.id === 'f-visual-orders';
  return makeFinding({
    id: finding.id,
    source: 'visual',
    severity: finding.severity,
    confidence: 1,
    category: 'visual',
    title: finding.title,
    target: path,
    pageId: `page-${finding.id}`,
    pageUrl: `http://localhost:5173${path}`,
    ruleId: 'visual-regression',
    observations: [
      {
        text: resized
          ? 'The page renders at a different size than its approved baseline at 1280x800; counted as 100 % changed.'
          : '3.4 % of the pixels differ from the approved baseline at 1280x800.',
        evidenceIds: [`${finding.id}-diff`],
      },
    ],
    hypothesis:
      'A style, layout or content change altered how the page renders since the baseline was approved.',
    recommendation:
      'Review the diff image. If the change is intended, approve the new image as the baseline; otherwise revert the change.',
    reproductionSteps: [
      `Open ${path} at a 1280x800 viewport.`,
      'Compare it with the approved baseline image.',
    ],
  });
}

/** The demo's stored OpenAPI approval: four parameterless GET operations of the api. */
function demoApprovals(now: number): OpenApiApprovalInfo[] {
  return [
    {
      projectId: DEMO_PROJECT_ID,
      origin: 'http://localhost:3001',
      operations: ['GET /health', 'GET /api/categories', 'GET /api/cart', 'GET /api/stores'],
      approvedAt: now - 2 * 24 * 3_600_000,
    },
    {
      projectId: DEMO_PROJECT_ID,
      origin: 'http://localhost:8080',
      operations: ['GET /v1/status', 'GET /v1/regions/{region}/stock'],
      approvedAt: now - 6 * 24 * 3_600_000,
    },
  ];
}

export interface DemoHistoryOptions {
  /** Reply delay in ms, so loading states show in the preview. */
  delayMs?: number;
}

/** The demo backend over the run store. */
export function createDemoHistoryBackend(
  store: StoreApi<RunStoreState>,
  options: DemoHistoryOptions = {},
): HistoryBackend {
  const decisions = new Map<string, Decision>();
  let approvals = demoApprovals(Date.now());
  const delay = options.delayMs ?? 0;
  const reply = <T>(value: T): Promise<T> =>
    delay === 0
      ? Promise.resolve(value)
      : new Promise((resolve) => {
          setTimeout(() => {
            resolve(value);
          }, delay);
        });

  const runs = (): RunState[] => {
    const { current, history } = store.getState();
    const all =
      current === null
        ? history
        : [current, ...history.filter((run) => run.runId !== current.runId)];
    return [...all].sort((a, b) => b.startedAt - a.startedAt);
  };
  const runOf = (runId: string) => runs().find((run) => run.runId === runId);

  const revisionOf = (spec: DemoSpec, run: RunState): number => {
    const decision = decisions.get(spec.specId);
    return (
      spec.baseRevision + (decision?.action === 'approve' && run.startedAt > decision.at ? 1 : 0)
    );
  };
  const currentRevision = (spec: DemoSpec): number =>
    spec.baseRevision + (decisions.get(spec.specId)?.action === 'approve' ? 1 : 0);

  const resultInfo = (run: RunState, row: TestRow): RunResultInfo => {
    const spec = specOf(row);
    const revision = revisionOf(spec, run);
    const id = demoResultId(run.runId, row.id);
    const status = row.state === 'running' ? 'skipped' : row.state;
    const result: RunResultInfo = {
      id,
      specId: spec.specId,
      slug: row.id,
      title: row.title,
      origin: row.id.startsWith('gen') ? 'llm' : 'smoke',
      specStatus: 'kept',
      revisionId: `${spec.specId}-rev${String(revision)}`,
      revision,
      currentRevision: revision === currentRevision(spec),
      status,
      attempts: row.attempts ?? (status === 'failed' && row.title === DEMO_SPEC.guestOrder ? 2 : 1),
      durationMs: row.durationMs ?? null,
      failedStepIndex: failedStepOf(row),
      errorMessage: row.message ?? null,
      healed: row.heal !== undefined,
      healPending: row.heal === 'pending' && !decisions.has(spec.specId),
      findings: run.findings.filter((finding) => finding.resultId === id).length,
    };
    if (row.priority !== undefined) {
      result.priority = row.priority;
    }
    return result;
  };

  const listItem = (run: RunState): RunListItem => ({
    ...listItemFromRunState(run),
    projectId: DEMO_PROJECT_ID,
    projectName: 'northwind-shop',
  });

  const detailOf = (run: RunState): RunDetail => {
    const findingsBySource: RunDetail['findingsBySource'] = {};
    for (const finding of run.findings) {
      const source = finding.source ?? 'runner';
      findingsBySource[source] = (findingsBySource[source] ?? 0) + 1;
    }
    const planned = run.tests.some((row) => row.id.startsWith('gen'));
    const analyses = run.findings.filter((finding) => finding.source === 'llm').length;
    return {
      summary: listItem(run),
      origins: ORIGINS,
      metrics: {
        totalMs: Math.max(0, (run.summary?.finishedAt ?? run.startedAt) - run.startedAt),
        llmCalls: planned ? { calibrate: 1, plan: 1, generate: 2, analyze_failure: analyses } : {},
      },
      pages: run.pages.map((page, index) => ({
        id: `p${run.runId}-${String(index + 1)}`,
        url: page.url,
        documentStatus: page.status,
        pageErrors: page.errors,
        consoleErrors: 0,
        httpErrorResponses: 0,
        transportFailures: 0,
        axeStatus: 'ok',
        axeViolations: 0,
        lcpMs: null,
        cls: null,
        ttfbMs: null,
        screenshotEvidenceId: null,
      })),
      results: run.tests.map((row) => resultInfo(run, row)),
      findingsBySource,
      scanner: run.summary?.scanner ?? null,
    };
  };

  const findRow = (resultId: string): { run: RunState; row: TestRow } | undefined => {
    for (const run of runs()) {
      const row = run.tests.find((entry) => demoResultId(run.runId, entry.id) === resultId);
      if (row !== undefined) {
        return { run, row };
      }
    }
    return undefined;
  };

  const bundleOf = (run: RunState, row: TestRow): FailureBundle => {
    const result = resultInfo(run, row);
    const spec = specOf(row);
    const parts = bundleParts(run, row, result.id);
    const healStep =
      row.heal === undefined
        ? undefined
        : stepsOf(row.title).findIndex((step) => step['target'] === OLD_CHECKOUT);
    const steps: BundleStep[] = stepsOf(row.title).map((step, index) => ({
      index,
      action: typeof step['action'] === 'string' ? step['action'] : 'step',
      step,
    }));
    const failing = result.failedStepIndex;
    const timings = STEP_MS[row.title];
    const total = row.durationMs ?? 2000;
    const history: ActionHistoryEntryInfo[] = [];
    let at = run.startedAt + 20_000;
    for (const step of steps) {
      if (failing !== null && step.index > failing) {
        break;
      }
      const ms = timings?.[step.index] ?? Math.round(total / steps.length);
      const target =
        step.step !== null && typeof step.step === 'object' && !Array.isArray(step.step)
          ? step.step['target']
          : undefined;
      const text = target === undefined ? null : JSON.stringify(target);
      history.push({
        t: at,
        phase: 'before',
        stepIndex: step.index,
        action: step.action,
        target: text,
        ok: null,
        durationMs: null,
      });
      at += ms;
      history.push({
        t: at,
        phase: 'after',
        stepIndex: step.index,
        action: step.action,
        target: text,
        ok: failing === null || step.index !== failing,
        durationMs: ms,
      });
    }
    const failingStep = failing === null ? null : steps[failing];
    const size = screenshotSize();
    return {
      runId: run.runId,
      resultId: result.id,
      result: {
        status: result.status,
        attempts: result.attempts,
        durationMs: result.durationMs,
        failedStepIndex: failing,
        errorMessage: result.errorMessage,
        healed: result.healed,
        heal:
          healStep === undefined || healStep < 0
            ? null
            : {
                stepIndex: healStep,
                oldLocator: OLD_CHECKOUT,
                newLocator: NEW_CHECKOUT,
                matched: ['data-testid', 'role button'],
              },
      },
      spec: {
        specId: spec.specId,
        slug: row.id,
        title: row.title,
        origin: result.origin,
        status: 'kept',
        revisionId: result.revisionId,
        revision: result.revision,
        reason: result.revision > 1 ? 'heal_approved' : 'created',
        currentRevisionId: `${spec.specId}-rev${String(currentRevision(spec))}`,
        steps,
      },
      actionHistory: history,
      failingStep:
        failingStep === null || failingStep === undefined
          ? null
          : {
              ...failingStep,
              error: row.title === DEMO_SPEC.guestOrder ? CHECKOUT_ERROR : (row.message ?? null),
            },
      findings: [...parts.findings].sort(
        (a, b) => SOURCE_ORDER[a.severity] - SOURCE_ORDER[b.severity],
      ),
      locations: parts.locations,
      evidence: parts.evidence,
      screenshotEvidenceId: `${result.id}--${parts.screenshot.key}`,
      screenshotOutlines: parts.screenshot.outlines,
      screenshotInfo: { ...size, urlPath: parts.screenshot.urlPath },
    };
  };

  const pendingHeals = (): PendingHealInfo[] => {
    const seen = new Set<string>();
    const heals: PendingHealInfo[] = [];
    for (const run of runs()) {
      for (const row of run.tests) {
        const spec = specOf(row);
        if (row.heal !== 'pending' || seen.has(spec.specId) || decisions.has(spec.specId)) {
          continue;
        }
        seen.add(spec.specId);
        const resultId = demoResultId(run.runId, row.id);
        const index = stepsOf(row.title).findIndex((step) => step['target'] === OLD_CHECKOUT);
        heals.push({
          healId: `${spec.specId}:${resultId}`,
          specId: spec.specId,
          slug: row.id,
          title: row.title,
          baseRevisionId: `${spec.specId}-rev${String(spec.baseRevision)}`,
          baseRevision: spec.baseRevision,
          currentRevisionId: `${spec.specId}-rev${String(spec.baseRevision)}`,
          stale: false,
          runId: run.runId,
          resultId,
          createdAt: run.startedAt,
          steps: [
            {
              stepIndex: Math.max(0, index),
              oldLocator: OLD_CHECKOUT,
              newLocator: NEW_CHECKOUT,
              matched: ['data-testid', 'role button'],
            },
          ],
        });
      }
    }
    return heals;
  };

  const decide = (healId: string, action: Decision['action']) => {
    const heal = pendingHeals().find((entry) => entry.healId === healId);
    if (heal === undefined) {
      return reply({
        ok: false as const,
        code: 'not_found' as const,
        message: 'This heal is no longer waiting for a decision.',
      });
    }
    // Runs that exist already keep the revision they executed; only later runs use the new one.
    const newest = runs()[0]?.startedAt ?? 0;
    decisions.set(heal.specId, { at: Math.max(Date.now(), newest + 1), action });
    return reply({
      ok: true as const,
      specId: heal.specId,
      revisionId:
        action === 'approve' ? `${heal.specId}-rev${String((heal.baseRevision ?? 1) + 1)}` : null,
      revision: action === 'approve' ? (heal.baseRevision ?? 1) + 1 : null,
    });
  };

  return {
    kind: 'demo',
    listRuns(params = {}) {
      const list = runs()
        .filter((run) => run.status !== 'running')
        .map(listItem)
        .filter((run) => params.projectId === undefined || run.projectId === params.projectId);
      return reply({ runs: list.slice(0, params.limit ?? 50), nextCursor: null });
    },
    getRun(runId) {
      const run = runOf(runId);
      return reply(run === undefined ? null : detailOf(run));
    },
    diffRuns(before, after) {
      const was = runOf(before);
      const now = runOf(after);
      if (was === undefined || now === undefined) {
        return reply({
          ok: false as const,
          code: 'not_found' as const,
          message: 'One of these runs is not stored.',
        });
      }
      return reply({
        ok: true as const,
        diff: diffResults(before, detailOf(was).results, after, detailOf(now).results),
      });
    },
    exportRun(runId) {
      const run = runOf(runId);
      if (run === undefined) {
        return reply(null);
      }
      const detail = detailOf(run);
      const document: RunExport = {
        format: 'verdict.run',
        version: 1,
        exportedAt: Date.now(),
        engineVersion: '0.0.0-preview',
        run: {
          id: run.runId,
          project: { id: DEMO_PROJECT_ID, name: 'northwind-shop' },
          target: detail.summary.target,
          origins: ORIGINS,
          mode: run.mode,
          status: detail.summary.status,
          phase: detail.summary.phase,
          startedAt: run.startedAt,
          finishedAt: detail.summary.finishedAt,
          partial: run.partial,
          // As stored: the score's JSON, without absent optional fields.
          score:
            run.score === null
              ? null
              : (JSON.parse(JSON.stringify(run.score)) as RunExport['run']['score']),
          metrics: detail.metrics,
        },
        pages: detail.pages.map((page) => ({
          id: page.id,
          url: page.url,
          documentStatus: page.documentStatus,
          pageErrors: page.pageErrors,
          consoleErrors: page.consoleErrors,
          httpErrorResponses: page.httpErrorResponses,
          transportFailures: page.transportFailures,
          axeStatus: page.axeStatus,
          axeViolations: [],
          lcpMs: null,
          cls: null,
          ttfbMs: null,
          screenshot: null,
        })),
        specs: [],
        results: detail.results.map((result) => ({
          id: result.id,
          specId: result.specId,
          specRevisionId: result.revisionId,
          status: result.status,
          attempts: result.attempts,
          durationMs: result.durationMs,
          failedStepIndex: result.failedStepIndex,
          errorMessage: result.errorMessage,
          actionHistory: [],
          healed: result.healed,
          heal: null,
        })),
        findings: [],
        evidence: [],
      };
      return reply(document);
    },
    listFindings(runId) {
      const run = runOf(runId);
      if (run === undefined) {
        return reply([]);
      }
      const bundled = new Map<string, FindingInfo>();
      for (const row of run.tests) {
        const id = demoResultId(run.runId, row.id);
        for (const finding of bundleParts(run, row, id).findings) {
          bundled.set(finding.id, finding);
        }
      }
      const list = run.findings.map(
        (finding): FindingInfo =>
          bundled.get(finding.id) ??
          demoSecurityInfo(finding.id) ??
          (finding.source === 'visual' ? visualFinding(finding) : undefined) ??
          makeFinding({
            id: finding.id,
            source: finding.source ?? 'scanner',
            severity: finding.severity,
            confidence: finding.confidence ?? 1,
            category: finding.category ?? 'a11y',
            title: finding.title,
            target: finding.target,
            resultId: finding.resultId ?? null,
          }),
      );
      return reply(list.sort((a, b) => SOURCE_ORDER[a.severity] - SOURCE_ORDER[b.severity]));
    },
    getBundle(resultId) {
      const found = findRow(resultId);
      return reply(found === undefined ? null : bundleOf(found.run, found.row));
    },
    async readEvidence(runId, evidenceId) {
      // A probe finding's recorded exchange: only from a run that reported the finding.
      const probeExchange = DEMO_PROBE_EXCHANGES[evidenceId];
      if (probeExchange !== undefined) {
        const findingId = evidenceId.split(':')[1] ?? '';
        if (!(runOf(runId)?.findings.some((finding) => finding.id === findingId) ?? false)) {
          return reply<EvidenceReadResult>({
            ok: false,
            code: 'not_found',
            message: 'No such evidence in this run.',
          });
        }
        const text = JSON.stringify(probeExchange);
        return reply<EvidenceReadResult>({
          ok: true,
          evidenceId,
          kind: 'http_response',
          content: { type: 'text', text, truncated: false, bytes: text.length },
        });
      }
      const [resultId, key] = evidenceId.split('--');
      const found = resultId === undefined ? undefined : findRow(resultId);
      if (found?.run.runId !== runId || key === undefined) {
        return reply<EvidenceReadResult>({
          ok: false,
          code: 'not_found',
          message: 'No such evidence in this run.',
        });
      }
      const parts = bundleParts(found.run, found.row, resultId ?? '');
      const entry = parts.evidence.find((item) => item.id === evidenceId);
      if (entry === undefined) {
        return reply<EvidenceReadResult>({
          ok: false,
          code: 'not_found',
          message: 'No such evidence in this run.',
        });
      }
      if (entry.kind === 'screenshot') {
        const size = screenshotSize();
        const base64 = await svgToPngBase64(parts.screenshot.svg, size.width, size.height);
        return reply<EvidenceReadResult>({
          ok: true,
          evidenceId,
          kind: 'screenshot',
          content: {
            type: 'image',
            mimeType: 'image/png',
            base64,
            bytes: Math.round((base64.length * 3) / 4),
          },
        });
      }
      const text = TEXT[key]?.() ?? '';
      return reply<EvidenceReadResult>({
        ok: true,
        evidenceId,
        kind: entry.kind,
        content: { type: 'text', text, truncated: false, bytes: text.length },
      });
    },
    listHeals(projectId) {
      return reply(projectId === DEMO_PROJECT_ID ? pendingHeals() : []);
    },
    approveHeal(healId) {
      return decide(healId, 'approve');
    },
    rejectHeal(healId) {
      return decide(healId, 'reject');
    },
    async visualImage(runId, findingId, kind) {
      // Like the engine: a finding outside the requested run is not found.
      const finding = runOf(runId)?.findings.find(
        (entry) => entry.id === findingId && entry.source === 'visual',
      );
      if (finding === undefined) {
        return reply({ found: false, image: null });
      }
      const resized = findingId === 'f-visual-orders';
      if (resized && kind === 'diff') {
        return reply({ found: true, image: null });
      }
      const height = resized && kind === 'candidate' ? 1184 : 800;
      const svg = resized
        ? tallPageSvg(finding.target ?? '/', height)
        : kind === 'diff'
          ? checkoutDiffSvg()
          : checkoutVisualSvg(kind === 'baseline' ? 'baseline' : 'candidate');
      const base64 = await svgToPngBase64(svg, 1280, height);
      return reply({
        found: true,
        image: {
          mimeType: 'image/png' as const,
          base64,
          bytes: Math.round((base64.length * 3) / 4),
        },
      });
    },
    approveVisual(runId, findingId) {
      const owned = runOf(runId)?.findings.some(
        (entry) => entry.id === findingId && entry.source === 'visual',
      );
      return reply(
        owned === true
          ? { ok: true as const, baselineId: `baseline-${findingId}` }
          : {
              ok: false as const,
              code: 'not_found' as const,
              message: 'This visual change is not part of the run.',
            },
      );
    },
    listOpenApiApprovals(projectId) {
      return reply(approvals.filter((approval) => approval.projectId === projectId));
    },
    revokeOpenApiOperations(projectId, origin, operations) {
      const current = approvals.find(
        (approval) => approval.projectId === projectId && approval.origin === origin,
      );
      // Like the engine: only operations of the stored approval can be retained.
      if (
        current === undefined ||
        operations.some((entry) => !current.operations.includes(entry))
      ) {
        return Promise.reject(new Error('Only operations in a stored approval can be retained.'));
      }
      const kept = current.operations.filter((entry) => operations.includes(entry));
      const next: OpenApiApprovalInfo = {
        projectId,
        origin,
        operations: kept,
        approvedAt: Date.now(),
      };
      approvals = [
        ...approvals.filter(
          (approval) => !(approval.projectId === projectId && approval.origin === origin),
        ),
        next,
      ];
      return reply(next);
    },
    clearOpenApiApproval(projectId, origin) {
      const before = approvals.length;
      approvals = approvals.filter(
        (approval) => !(approval.projectId === projectId && approval.origin === origin),
      );
      return reply(approvals.length < before);
    },
  };
}
