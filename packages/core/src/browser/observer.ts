import type { BrowserContext, ConsoleMessage, Page, Request, Response } from 'playwright';
import type { OriginSet } from '../network/index.js';
import type { Redactor } from '../security/index.js';
import { cap, logUrl, rawText, redactCapped, redactSequence } from './redaction.js';

// Context-level listeners (SPEC §3.2, §5.2). They are installed on the context before its first
// page exists, so nothing between request and listener registration is missed. Page errors
// (uncaught exceptions), console errors, HTTP error responses (completed, status >= 400) and
// transport failures (DNS, refused, aborted) are kept apart. Every text that can carry page
// content is redacted as a whole before it is truncated. Console messages and page errors are
// kept raw in memory and redacted per logical source (the console stream, the page-error
// stream) whenever they are read, so a secret split across two messages is still masked.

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
  /** Uncaught exceptions, redacted as one stream. */
  pageErrors(): PageErrorRecord[];
  /** Every console message, redacted as one stream. */
  console(): ConsoleRecord[];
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

function push<T>(list: T[], item: T): void {
  if (list.length < MAX_RECORDS) list.push(item);
}

export function observeContext(
  context: BrowserContext,
  redactor: Redactor,
  originSet: OriginSet,
): Observations {
  const redact = (text: string, max: number): string => redactCapped(text, redactor, max);
  const redactUrl = (url: string): string => logUrl(url, redactor);
  const rawPageErrors: PageErrorRecord[] = [];
  const rawConsole: ConsoleRecord[] = [];
  let pageErrorView: { readonly count: number; readonly records: PageErrorRecord[] } | undefined;
  let consoleView: { readonly count: number; readonly records: ConsoleRecord[] } | undefined;
  const httpErrors: HttpErrorRecord[] = [];
  const transportFailures: TransportFailureRecord[] = [];
  const responses: ResponseRecord[] = [];
  const pendingBodies = new Set<Promise<void>>();
  let tracked: Page | null = null;
  let documentStatus: number | null = null;
  let loadedAt: number | null = null;

  context.on('weberror', (webError) => {
    const error = webError.error();
    push(rawPageErrors, {
      t: Date.now(),
      message: rawText(error.message),
      stack: error.stack === undefined ? null : rawText(error.stack),
    });
  });

  context.on('console', (message: ConsoleMessage) => {
    push(rawConsole, {
      t: Date.now(),
      type: message.type(),
      // Browser log entries carry no arguments; console API calls carry at least one.
      source: message.args().length === 0 ? 'browser' : 'page',
      text: rawText(message.text()),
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

  const pageErrors = (): PageErrorRecord[] => {
    if (pageErrorView?.count !== rawPageErrors.length) {
      const messages = redactSequence(
        rawPageErrors.map((record) => record.message),
        redactor,
      );
      const records = rawPageErrors.map((record, index) => {
        const message = messages[index] ?? '';
        return {
          t: record.t,
          message: cap(message, MAX_TEXT),
          stack:
            record.stack === null ? null : cap(redactStack(record, message, redactor), MAX_STACK),
        };
      });
      pageErrorView = { count: rawPageErrors.length, records };
    }
    return [...pageErrorView.records];
  };

  const readConsole = (): ConsoleRecord[] => {
    if (consoleView?.count !== rawConsole.length) {
      const texts = redactSequence(
        rawConsole.map((record) => record.text),
        redactor,
      );
      const records = rawConsole.map((record, index) => ({
        ...record,
        text: cap(texts[index] ?? '', MAX_TEXT),
      }));
      consoleView = { count: rawConsole.length, records };
    }
    return [...consoleView.records];
  };

  return {
    pageErrors,
    console: readConsole,
    httpErrors,
    transportFailures,
    responses,
    documentStatus: () => documentStatus,
    loadedAt: () => loadedAt,
    consoleErrors: () =>
      readConsole().filter((record) => record.type === 'error' && record.source === 'page'),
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

/**
 * A stack starts with the error's message. That part takes the message's stream-redacted form
 * (so a secret split across two errors stays masked); the rest is redacted on its own.
 */
function redactStack(record: PageErrorRecord, redactedMessage: string, redactor: Redactor): string {
  const stack = record.stack ?? '';
  const at = record.message === '' ? -1 : stack.indexOf(record.message);
  if (at < 0) return redactor.redact(stack);
  const before = stack.slice(0, at);
  const after = stack.slice(at + record.message.length);
  return `${redactor.redact(before)}${redactedMessage}${redactor.redact(after)}`;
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
