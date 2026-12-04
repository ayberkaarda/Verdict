import type { BrowserContext, ConsoleMessage, Page, Request, Response } from 'playwright';
import { urlForLog, type OriginSet } from '../network/index.js';
import type { Redactor } from '../security/index.js';

// Context-level listeners (SPEC §3.2, §5.2). They are installed on the context before its first
// page exists, so nothing between request and listener registration is missed. Page errors
// (uncaught exceptions), console errors, HTTP error responses (completed, status >= 400) and
// transport failures (DNS, refused, aborted) are kept apart. Every text that can carry page
// content is redacted as a whole before it is truncated and stored.

export interface PageErrorRecord {
  readonly t: number;
  readonly message: string;
  readonly stack: string | null;
}

export interface ConsoleRecord {
  readonly t: number;
  readonly type: string;
  /**
   * `page` for calls of the console API; `browser` for messages the browser logs itself
   * ("Failed to load resource: ..."), which repeat HTTP errors and transport failures.
   */
  readonly source: 'page' | 'browser';
  readonly text: string;
}

export interface HttpErrorRecord {
  readonly t: number;
  readonly url: string;
  readonly method: string;
  readonly status: number;
  readonly resourceType: string;
  /** The response came from an OriginSet origin (the app, not a CDN). */
  readonly fromOriginSet: boolean;
  /** First 300 characters of the (redacted) body, when it could be read. */
  bodyPreview: string | null;
}

export interface TransportFailureRecord {
  readonly t: number;
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly failure: string;
}

export interface ResponseRecord {
  readonly t: number;
  /** The raw URL, kept in memory for pattern matching only; never written out. */
  readonly rawUrl: string;
  readonly status: number;
  readonly fromOriginSet: boolean;
}

export interface Observations {
  readonly pageErrors: PageErrorRecord[];
  readonly console: ConsoleRecord[];
  readonly httpErrors: HttpErrorRecord[];
  readonly transportFailures: TransportFailureRecord[];
  readonly responses: ResponseRecord[];
  /** Status of the last main-document response of the observed page, if any. */
  documentStatus(): number | null;
  /** Epoch ms of the last `load` event of the observed page, if any. */
  loadedAt(): number | null;
  /** `console.error` calls of the page; the browser's own log entries are not counted. */
  consoleErrors(): ConsoleRecord[];
  /** 5xx responses from OriginSet origins. */
  serverErrors(): HttpErrorRecord[];
  /** Waits (bounded) for pending body reads of HTTP error responses. */
  settle(timeoutMs: number): Promise<void>;
  /** Binds the main-document and `load` tracking to `page`. */
  track(page: Page): void;
}

const MAX_TEXT = 2000;
const MAX_STACK = 4000;
const BODY_PREVIEW = 300;
const MAX_RECORDS = 500;
/** Requests the network policy aborted itself; they are reported as blocked, not as failures. */
const BLOCKED_FAILURE = 'net::ERR_BLOCKED_BY_CLIENT';
const BODY_TYPES = new Set(['document', 'xhr', 'fetch']);

function cap(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function push<T>(list: T[], item: T): void {
  if (list.length < MAX_RECORDS) list.push(item);
}

export function observeContext(
  context: BrowserContext,
  redactor: Redactor,
  originSet: OriginSet,
): Observations {
  const redact = (text: string, max: number): string => cap(redactor.redact(text), max);
  const redactUrl = (url: string): string => redactor.redact(urlForLog(url));
  const pageErrors: PageErrorRecord[] = [];
  const consoleRecords: ConsoleRecord[] = [];
  const httpErrors: HttpErrorRecord[] = [];
  const transportFailures: TransportFailureRecord[] = [];
  const responses: ResponseRecord[] = [];
  const pendingBodies = new Set<Promise<void>>();
  let tracked: Page | null = null;
  let documentStatus: number | null = null;
  let loadedAt: number | null = null;

  context.on('weberror', (webError) => {
    const error = webError.error();
    push(pageErrors, {
      t: Date.now(),
      message: redact(error.message, MAX_TEXT),
      stack: error.stack === undefined ? null : redact(error.stack, MAX_STACK),
    });
  });

  context.on('console', (message: ConsoleMessage) => {
    push(consoleRecords, {
      t: Date.now(),
      type: message.type(),
      // Browser log entries carry no arguments; console API calls carry at least one.
      source: message.args().length === 0 ? 'browser' : 'page',
      text: redact(message.text(), MAX_TEXT),
    });
  });

  context.on('response', (response: Response) => {
    const request = response.request();
    const status = response.status();
    const rawUrl = response.url();
    const fromOriginSet = originSet.has(rawUrl);
    push(responses, { t: Date.now(), rawUrl, status, fromOriginSet });
    if (tracked !== null && isMainDocument(request, tracked)) documentStatus = status;
    if (status < 400) return;
    const record: HttpErrorRecord = {
      t: Date.now(),
      url: redactUrl(rawUrl),
      method: request.method(),
      status,
      resourceType: request.resourceType(),
      fromOriginSet,
      bodyPreview: null,
    };
    push(httpErrors, record);
    if (fromOriginSet && BODY_TYPES.has(record.resourceType)) {
      const read = response
        .text()
        .then((body) => {
          record.bodyPreview = redact(body, BODY_PREVIEW);
        })
        .catch(() => undefined)
        .finally(() => pendingBodies.delete(read));
      pendingBodies.add(read);
    }
  });

  context.on('requestfailed', (request: Request) => {
    const failure = request.failure()?.errorText ?? 'unknown';
    // Chromium reports policy aborts as `net::ERR_BLOCKED_BY_CLIENT.Inspector`.
    if (failure.startsWith(BLOCKED_FAILURE)) return;
    push(transportFailures, {
      t: Date.now(),
      url: redactUrl(request.url()),
      method: request.method(),
      resourceType: request.resourceType(),
      failure: redact(failure, MAX_TEXT),
    });
  });

  return {
    pageErrors,
    console: consoleRecords,
    httpErrors,
    transportFailures,
    responses,
    documentStatus: () => documentStatus,
    loadedAt: () => loadedAt,
    consoleErrors: () =>
      consoleRecords.filter((record) => record.type === 'error' && record.source === 'page'),
    serverErrors: () => httpErrors.filter((record) => record.status >= 500 && record.fromOriginSet),
    async settle(timeoutMs: number): Promise<void> {
      if (pendingBodies.size === 0) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all([...pendingBodies]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
    },
    track(page: Page): void {
      tracked = page;
      page.on('load', () => {
        loadedAt = Date.now();
      });
    },
  };
}

function isMainDocument(request: Request, page: Page): boolean {
  if (!request.isNavigationRequest() || request.resourceType() !== 'document') return false;
  try {
    const frame = request.frame();
    return frame === page.mainFrame();
  } catch {
    // Service-worker requests have no frame.
    return false;
  }
}
