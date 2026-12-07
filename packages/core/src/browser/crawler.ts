import type { Page, Response } from 'playwright';
import { destinationOrigin, type BlockedRequest, type OriginSet } from '../network/index.js';
import type {
  CapturedForm,
  CapturedFormInput,
  CapturedQueryLink,
  CapturedSessionLink,
} from '../probes/types.js';
import type { SecurityHeaderSnapshot } from '../scanner/types.js';
import type { Redactor } from '../security/index.js';
import { CancelledError, errorMessage, sleep } from './abort.js';
import { runAxe, SKIPPED_AXE, type AxeSummary } from './axe.js';
import { captureScreenshot, type EvidenceWriter } from './evidence.js';
import { navigate } from './navigate.js';
import { structuralUrl } from '../security/structural-key.js';
import { logUrl } from './redaction.js';
import {
  observeContext,
  type ConsoleRecord,
  type HttpErrorRecord,
  type PageErrorRecord,
  type TransportFailureRecord,
} from './observer.js';
import { BrowserPoolClosedError, type BrowserPool, type StorageState } from './pool.js';
import { installVitalsCollector, readVitals, type Vitals } from './vitals.js';

// Crawler (SPEC §3.2): breadth-first from the start URL over same-origin links, at most
// `maxDepth` link hops and `maxPages` pages. Each page gets its own policed context from the
// pool, so listeners, blocked requests and errors are attributed to exactly one page, and
// pages of one BFS level are visited in parallel up to the pool's worker count.

export interface CrawlOptions {
  readonly startUrl: string;
  readonly originSet: OriginSet;
  /** Link hops from the start page (SPEC: 2). */
  readonly maxDepth: number;
  /** Pages visited at most, the start page included (SPEC: 40). */
  readonly maxPages: number;
  /** Screenshots go to `<evidence>/pages/`. */
  readonly evidence: EvidenceWriter;
  readonly redactor: Redactor;
  readonly signal: AbortSignal;
  readonly onPage: (page: CrawledPage) => void;
  /**
   * A logged-in state: a saved file, or the state itself (session-only credentials keep it in
   * memory, never on disk).
   */
  readonly storageState?: string | StorageState;
  /** Navigation timeout per page (default 15 000 ms). */
  readonly navigationTimeoutMs?: number;
  /**
   * Record forms, same-origin query links and the session-ending links the crawl skips on each
   * page (`CrawledPage.forms`, `queryLinks`, `sessionLinks`) for the security probes. Default
   * false.
   */
  readonly captureSurface?: boolean;
}

export interface CrawledPage {
  /** BFS order, 0 for the start page. */
  readonly index: number;
  readonly depth: number;
  /** Final URL after redirects (redacted). */
  readonly url: string;
  /** The URL the crawler navigated to (redacted). */
  readonly requestedUrl: string;
  /** Main-document HTTP status; `null` when no response arrived. */
  readonly status: number | null;
  /** Why navigation failed (redacted), or `null`. */
  readonly navigationError: string | null;
  readonly title: string | null;
  /** `console.error` messages; counted apart from page errors. */
  readonly consoleErrors: ConsoleRecord[];
  /** Uncaught exceptions (`pageerror`). */
  readonly pageErrors: PageErrorRecord[];
  /** Transport failures (`requestfailed`): DNS, refused, aborted. Policy blocks excluded. */
  readonly failedRequests: TransportFailureRecord[];
  /** Completed responses with status >= 400. */
  readonly httpErrors: HttpErrorRecord[];
  readonly axe: AxeSummary;
  readonly vitals: Vitals;
  /** JPEG q60 with sensitive inputs masked; `null` when not captured. */
  readonly screenshotPath: string | null;
  /** Requests the network policy blocked on this page (URLs redacted). */
  readonly blocked: BlockedRequest[];
  readonly durationMs: number;
  /**
   * Security headers of the main-document response (redacted, capped); null when no response
   * arrived, absent from producers that do not capture them.
   */
  readonly documentHeaders?: SecurityHeaderSnapshot | null;
  /**
   * `origin + pathname` of the final URL when it is on the app, each path segment holding a secret
   * replaced by a keyed token (security/structural-key.ts): the header rules key findings on it.
   * `null` off the app or without a response; absent from producers that do not set it.
   */
  readonly documentTarget?: string | null;
  /** Forms on the page (no input values); present with `captureSurface`. */
  readonly forms?: readonly CapturedForm[];
  /** Same-origin links with a query string; present with `captureSurface`. */
  readonly queryLinks?: readonly CapturedQueryLink[];
  /** Logout links and forms the crawl did not follow; present with `captureSurface`. */
  readonly sessionLinks?: readonly CapturedSessionLink[];
}

export interface CrawlResult {
  /** In BFS order. */
  readonly pages: CrawledPage[];
  readonly cancelled: boolean;
  /** Same-origin links that were not visited because `maxPages` was reached. */
  readonly skippedByLimit: number;
  readonly durationMs: number;
}

const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;
/** SPEC §9.3: after `load`, wait 1 s for things to settle. */
const SETTLE_MS = 1000;
const SCREENSHOT_TIMEOUT_MS = 5000;
const MAX_LINKS_PER_PAGE = 500;
const MAX_TITLE = 200;

/** Paths that are not HTML pages; the crawler never navigates to them. */
const NON_PAGE_EXTENSION =
  /\.(?:png|jpe?g|gif|webp|svg|ico|pdf|zip|gz|tar|rar|7z|exe|dmg|msi|mp3|mp4|webm|avi|mov|woff2?|ttf|otf|css|js|mjs|map|json|xml|txt|csv)$/i;
/** Links that would end the session the crawl may depend on. */
const SESSION_ENDING = /(?:^|\/)(?:log-?out|sign-?out)(?:\/|$)/i;

const MAX_FORMS_PER_PAGE = 20;
const MAX_INPUTS_PER_FORM = 30;
const MAX_QUERY_LINKS_PER_PAGE = 50;
const MAX_SESSION_LINKS_PER_PAGE = 20;
const MAX_LABEL = 80;
const MAX_NAME = 100;
/** Input types that submit or decorate; they carry no parameter the probes can vary. */
const NON_PARAMETER_TYPES = new Set(['submit', 'button', 'reset', 'image', 'file']);

/**
 * Reads the structure of forms and links; never an input value (no `.value`, no `value`
 * attribute). Attributes are read with `getAttribute` so a field named `action` cannot shadow the
 * form's own properties.
 */
const SURFACE_SCRIPT = `(() => {
  const text = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  const forms = Array.from(document.querySelectorAll('form'), (form) => ({
    action: form.getAttribute('action'),
    method: form.getAttribute('method'),
    label: text(form.querySelector('button, input[type=submit]') || form),
    fields: Array.from(form.querySelectorAll('input, textarea, select'), (el) => ({
      name: el.getAttribute('name'),
      type: el.localName === 'input' ? el.getAttribute('type') : el.localName,
    })),
  }));
  const links = Array.from(document.querySelectorAll('a[href]'), (a) => ({
    href: a.href,
    label: text(a),
  }));
  return { base: document.baseURI, forms: forms.slice(0, 200), links: links.slice(0, 2000) };
})()`;

const LINKS_SCRIPT = `Array.from(document.querySelectorAll('a[href]:not([download])'), (a) => a.href).slice(0, ${String(MAX_LINKS_PER_PAGE)})`;

/** Normalised crawl key of `href` if it is a crawlable link on `origin`, otherwise `null`. */
export function crawlKey(href: string, origin: string): string | null {
  if (!URL.canParse(href)) return null;
  const url = new URL(href);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (destinationOrigin(url) !== origin) return null;
  if (NON_PAGE_EXTENSION.test(url.pathname) || SESSION_ENDING.test(url.pathname)) return null;
  url.hash = '';
  return url.href;
}

class OnPageError extends Error {
  constructor(override readonly cause: unknown) {
    super('onPage failed');
  }
}

interface Visit {
  readonly page: CrawledPage;
  readonly links: string[];
  readonly finalKey: string | null;
}

export async function crawl(pool: BrowserPool, opts: CrawlOptions): Promise<CrawlResult> {
  const started = Date.now();
  const origin = destinationOrigin(opts.startUrl);
  if (origin === null || !opts.originSet.has(opts.startUrl)) {
    throw new Error('Start URL is not in the OriginSet');
  }
  const startKey = crawlKey(opts.startUrl, origin) ?? new URL(opts.startUrl).href;
  const seen = new Set<string>([startKey]);
  const pages: CrawledPage[] = [];
  let scheduled = 1;
  let skippedByLimit = 0;
  let level: { url: string; depth: number; index: number }[] = [
    { url: startKey, depth: 0, index: 0 },
  ];

  while (level.length > 0 && !opts.signal.aborted && !pool.closed) {
    const visits = await Promise.all(
      level.map((item) => visitPage(pool, opts, origin, item.url, item.depth, item.index)),
    );
    const next: typeof level = [];
    for (const [i, visit] of visits.entries()) {
      const item = level[i];
      if (visit === null || item === undefined) continue;
      pages.push(visit.page);
      if (visit.finalKey !== null) seen.add(visit.finalKey);
      if (item.depth >= opts.maxDepth) continue;
      for (const link of visit.links) {
        if (seen.has(link)) continue;
        seen.add(link);
        if (scheduled >= opts.maxPages) {
          skippedByLimit += 1;
          continue;
        }
        next.push({ url: link, depth: item.depth + 1, index: scheduled });
        scheduled += 1;
      }
    }
    level = next;
  }

  return {
    pages,
    cancelled: opts.signal.aborted || pool.closed,
    skippedByLimit,
    durationMs: Date.now() - started,
  };
}

async function visitPage(
  pool: BrowserPool,
  opts: CrawlOptions,
  origin: string,
  url: string,
  depth: number,
  index: number,
): Promise<Visit | null> {
  const started = Date.now();
  const { redactor, originSet, signal } = opts;
  const redact = (text: string): string => redactor.redact(text);
  const redactUrl = (text: string): string => logUrl(text, redactor);
  try {
    const visit = await pool.withContext(
      async (context, policy) => {
        const observations = observeContext(context, redactor, originSet);
        await installVitalsCollector(context);
        const page = await context.newPage();
        observations.track(page);

        let status: number | null = null;
        let navigationError: string | null = null;
        let documentHeaders: SecurityHeaderSnapshot | null = null;
        try {
          const response = await navigate(page, policy, url, {
            waitUntil: 'load',
            timeout: opts.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
          });
          status = response?.status() ?? null;
          if (response !== null) documentHeaders = await snapshotHeaders(response, redact);
        } catch (error) {
          if (signal.aborted || pool.closed) throw new CancelledError();
          navigationError = redact(errorMessage(error));
        }
        status ??= observations.documentStatus();

        const finalUrl = page.url();
        const onApp = destinationOrigin(finalUrl) === origin;
        let vitals: Vitals = { lcpMs: null, cls: null, ttfbMs: null };
        let links: string[] = [];
        let surface: Surface | null = null;
        let title: string | null = null;
        let axe = SKIPPED_AXE;
        let screenshotPath: string | null = null;
        if (navigationError === null && onApp) {
          await sleep(SETTLE_MS, signal);
          vitals = await readVitals(page);
          links = await extractLinks(page, origin);
          if (opts.captureSurface === true) {
            surface = await captureSurface(page, opts, origin, redactUrl, redact);
          }
          title = await readTitle(page, redact);
          const image = await captureScreenshot(page, originSet, SCREENSHOT_TIMEOUT_MS);
          screenshotPath =
            image === null
              ? null
              : await opts.evidence
                  .write(['pages', `${String(index).padStart(3, '0')}.jpg`], image)
                  .catch(() => null);
          axe = await runAxe(page);
        }
        if (signal.aborted || pool.closed) throw new CancelledError();
        await observations.settle(1000);

        const crawled: CrawledPage = {
          index,
          depth,
          url: redactUrl(finalUrl),
          requestedUrl: redactUrl(url),
          status,
          navigationError,
          title,
          consoleErrors: observations.consoleErrors(),
          pageErrors: observations.pageErrors(),
          failedRequests: [...observations.transportFailures],
          httpErrors: [...observations.httpErrors],
          axe,
          vitals,
          screenshotPath,
          // The policy redacts each URL as a whole before it caps it.
          blocked: [...policy.blocked],
          durationMs: Date.now() - started,
          documentHeaders,
          documentTarget: onApp ? structuralUrl(finalUrl, redactor) : null,
          ...(opts.captureSurface === true
            ? {
                forms: surface?.forms ?? [],
                queryLinks: surface?.queryLinks ?? [],
                sessionLinks: surface?.sessionLinks ?? [],
              }
            : {}),
        };
        return { page: crawled, links, finalKey: onApp ? crawlKey(finalUrl, origin) : null };
      },
      {
        originSet,
        signal,
        redact,
        ...(opts.storageState === undefined ? {} : { storageState: opts.storageState }),
      },
    );
    try {
      opts.onPage(visit.page);
    } catch (callbackError) {
      // The caller's own failure; it is not turned into a page record.
      throw new OnPageError(callbackError);
    }
    return visit;
  } catch (error) {
    // A closed pool means the run is shutting down; the page is not recorded.
    if (signal.aborted || error instanceof BrowserPoolClosedError) return null;
    if (error instanceof OnPageError) throw error.cause;
    const page: CrawledPage = {
      index,
      depth,
      url: redactUrl(url),
      requestedUrl: redactUrl(url),
      status: null,
      navigationError: redact(errorMessage(error)),
      title: null,
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      httpErrors: [],
      axe: SKIPPED_AXE,
      vitals: { lcpMs: null, cls: null, ttfbMs: null },
      screenshotPath: null,
      blocked: [],
      durationMs: Date.now() - started,
      documentHeaders: null,
      documentTarget: null,
      ...(opts.captureSurface === true ? { forms: [], queryLinks: [], sessionLinks: [] } : {}),
    };
    opts.onPage(page);
    return { page, links: [], finalKey: null };
  }
}

async function extractLinks(page: Page, origin: string): Promise<string[]> {
  let hrefs: unknown;
  try {
    hrefs = await page.evaluate<unknown>(LINKS_SCRIPT);
  } catch {
    return [];
  }
  if (!Array.isArray(hrefs)) return [];
  const links: string[] = [];
  for (const href of hrefs) {
    if (typeof href !== 'string') continue;
    const key = crawlKey(href, origin);
    if (key !== null && !links.includes(key)) links.push(key);
  }
  return links;
}

interface Surface {
  readonly forms: CapturedForm[];
  readonly queryLinks: CapturedQueryLink[];
  readonly sessionLinks: CapturedSessionLink[];
}

interface RawSurface {
  readonly base: string;
  readonly forms: readonly {
    readonly action: string | null;
    readonly method: string | null;
    readonly label: string;
    readonly fields: readonly { readonly name: string | null; readonly type: string | null }[];
  }[];
  readonly links: readonly { readonly href: string; readonly label: string }[];
}

function isRawSurface(value: unknown): value is RawSurface {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { base?: unknown; forms?: unknown; links?: unknown };
  return typeof v.base === 'string' && Array.isArray(v.forms) && Array.isArray(v.links);
}

/**
 * Forms, query links and session-ending links of the page. Form actions and links are kept only
 * when the OriginSet allows them; values of inputs are never read.
 */
async function captureSurface(
  page: Page,
  opts: CrawlOptions,
  origin: string,
  redactUrl: (text: string) => string,
  redact: (text: string) => string,
): Promise<Surface> {
  const surface: Surface = { forms: [], queryLinks: [], sessionLinks: [] };
  let raw: unknown;
  try {
    raw = await page.evaluate<unknown>(SURFACE_SCRIPT);
  } catch {
    return surface;
  }
  if (!isRawSurface(raw)) return surface;
  const pageUrl = redactUrl(page.url());
  const label = (text: string): string => redact(text).slice(0, MAX_LABEL);
  const sessionSeen = new Set<string>();
  const addSession = (link: CapturedSessionLink): void => {
    const key = `${link.via}\n${link.method}\n${link.url}`;
    if (sessionSeen.has(key) || surface.sessionLinks.length >= MAX_SESSION_LINKS_PER_PAGE) return;
    sessionSeen.add(key);
    surface.sessionLinks.push(link);
  };

  for (const form of raw.forms) {
    const target = resolveHttp(form.action ?? '', raw.base);
    if (target === null || !opts.originSet.has(target.href)) continue;
    const method = form.method?.trim().toLowerCase() === 'post' ? 'POST' : 'GET';
    if (SESSION_ENDING.test(target.pathname)) {
      addSession({
        url: redactUrl(target.href),
        pageUrl,
        via: 'form',
        method,
        label: label(form.label),
      });
      continue;
    }
    if (surface.forms.length >= MAX_FORMS_PER_PAGE) continue;
    const inputs: CapturedFormInput[] = [];
    let hasPassword = false;
    for (const field of form.fields) {
      const type = (field.type ?? 'text').trim().toLowerCase() || 'text';
      if (type === 'password') hasPassword = true;
      const name = (field.name ?? '').trim();
      if (name === '' || NON_PARAMETER_TYPES.has(type)) continue;
      if (inputs.length >= MAX_INPUTS_PER_FORM) continue;
      inputs.push({ name: redact(name).slice(0, MAX_NAME), type: type.slice(0, 20) });
    }
    surface.forms.push({
      pageUrl,
      action: redactUrl(target.href),
      method,
      inputs,
      hasPassword,
    });
  }

  const querySeen = new Set<string>();
  for (const link of raw.links) {
    const target = resolveHttp(link.href, raw.base);
    if (target === null || destinationOrigin(target) !== origin) continue;
    if (SESSION_ENDING.test(target.pathname)) {
      addSession({
        url: redactUrl(target.href),
        pageUrl,
        via: 'link',
        method: 'GET',
        label: label(link.label),
      });
      continue;
    }
    if (target.search.length <= 1 || surface.queryLinks.length >= MAX_QUERY_LINKS_PER_PAGE) {
      continue;
    }
    target.hash = '';
    const url = redactUrl(target.href);
    if (querySeen.has(url)) continue;
    querySeen.add(url);
    const params: string[] = [];
    for (const name of target.searchParams.keys()) {
      if (!params.includes(name)) params.push(redact(name).slice(0, MAX_NAME));
    }
    surface.queryLinks.push({ url, pageUrl, params });
  }
  return surface;
}

function resolveHttp(href: string, base: string): URL | null {
  if (!URL.canParse(href, base)) return null;
  const url = new URL(href, base);
  return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
}

async function readTitle(page: Page, redact: (text: string) => string): Promise<string | null> {
  try {
    const title = (await page.title()).trim();
    return title === '' ? null : redact(title).slice(0, MAX_TITLE);
  } catch {
    return null;
  }
}

const MAX_HEADER_VALUE = 512;

/** How a CSP treats framing: no directive, only restrictive ones, or only permissive ones. */
export type FrameAncestorsState = 'absent' | 'restrictive' | 'permissive';

/** A source that lets any site (or any site of a scheme) embed the page. */
function permissiveFrameSource(source: string): boolean {
  return source === '*' || /^[a-z][a-z0-9+.-]*:$/i.test(source);
}

/**
 * Evaluates the `frame-ancestors` directives of the (comma-joined) policies. Browsers enforce
 * every policy, so one restrictive policy is enough to restrict framing; a directive that
 * allows `*` or a whole scheme restricts nothing.
 */
export function frameAncestorsState(csp: string | undefined): FrameAncestorsState {
  if (csp === undefined) return 'absent';
  let found = false;
  for (const policy of csp.split(',')) {
    for (const directive of policy.split(';')) {
      const [name, ...sources] = directive.trim().split(/\s+/);
      if (name?.toLowerCase() !== 'frame-ancestors') continue;
      found = true;
      if (!sources.some(permissiveFrameSource)) return 'restrictive';
    }
  }
  return found ? 'permissive' : 'absent';
}
/** The directive the network policy appends to every document to disable workers. */
const POLICY_WORKER_CSP = "worker-src 'none'";

/** The page's own CSP: the policy's injected directive is not the application's. */
function withoutPolicyCsp(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value === POLICY_WORKER_CSP) return undefined;
  const suffix = `, ${POLICY_WORKER_CSP}`;
  return value.endsWith(suffix) ? value.slice(0, -suffix.length) : value;
}

/**
 * Allowlisted security headers of a main-document response. Values go through the run redactor
 * and are capped; nothing else (cookies, authorization) is ever read into the snapshot.
 */
async function snapshotHeaders(
  response: Response,
  redact: (text: string) => string,
): Promise<SecurityHeaderSnapshot> {
  let headers: Record<string, string>;
  try {
    headers = await response.allHeaders();
  } catch {
    headers = response.headers();
  }
  const pageCsp = withoutPolicyCsp(headers['content-security-policy']);
  const read = (name: string): string | null => {
    const value = name === 'content-security-policy' ? pageCsp : headers[name];
    return value === undefined ? null : redact(value).slice(0, MAX_HEADER_VALUE);
  };
  const framing = frameAncestorsState(pageCsp);
  return {
    contentSecurityPolicy: read('content-security-policy'),
    // Decided on the full header: the capped value may have lost a late directive. True only
    // when a `frame-ancestors` directive actually restricts framing (not `*` or a bare scheme).
    frameAncestors: framing === 'restrictive',
    // A permissive CSP `frame-ancestors` takes precedence over X-Frame-Options, which then
    // protects nothing: report it as absent.
    xFrameOptions: framing === 'permissive' ? null : read('x-frame-options'),
    xContentTypeOptions: read('x-content-type-options'),
    strictTransportSecurity: read('strict-transport-security'),
    referrerPolicy: read('referrer-policy'),
    accessControlAllowOrigin: read('access-control-allow-origin'),
    accessControlAllowCredentials: read('access-control-allow-credentials'),
  };
}
