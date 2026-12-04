import {
  matchUrlPattern,
  SmokeStepActions,
  type EvidenceKind,
  type Step,
  type StepAction,
  type TestSpec,
  TestSpecSlugSchema,
} from '@verdict/shared';
import type { Page } from 'playwright';
import type { BlockedRequest, NetworkPolicy, OriginSet } from '../network/index.js';
import type { Redactor } from '../security/index.js';
import { CancelledError, errorMessage, sleep } from './abort.js';
import { captureScreenshot, type EvidenceWriter } from './evidence.js';
import { navigate } from './navigate.js';
import { logUrl } from './redaction.js';
import {
  observeContext,
  type ConsoleRecord,
  type HttpErrorRecord,
  type Observations,
  type PageErrorRecord,
  type TransportFailureRecord,
} from './observer.js';
import { BrowserPoolClosedError, type BrowserPool } from './pool.js';

// SpecRunner, Phase 1 subset (SPEC §5.2): `goto` and the observation assertions. Listeners are
// installed on the context before its first page exists; every step is recorded in the
// ActionHistory before and after it runs; a failing or timed-out test leaves redacted evidence.

export interface RunSpecOptions {
  /** Entry origin that `goto` paths are resolved against. */
  readonly baseUrl: string;
  readonly originSet: OriginSet;
  /** Failure evidence goes to `<evidence>/<slug>/`. */
  readonly evidence: EvidenceWriter;
  readonly redactor: Redactor;
  readonly signal: AbortSignal;
  /** Per step (SPEC: 5 000 ms). */
  readonly actionTimeoutMs: number;
  /** Per test (SPEC: 30 000 ms). */
  readonly testTimeoutMs: number;
  readonly storageState?: string;
}

export interface ActionHistoryEntry {
  /** Epoch milliseconds. */
  readonly t: number;
  readonly phase: 'before' | 'after';
  readonly stepIndex: number;
  readonly action: StepAction;
  /** Redacted description of the step's target (path, pattern), if it has one. */
  readonly target: string | null;
  /** `null` on the `before` entry. */
  readonly ok: boolean | null;
  /** `null` on the `before` entry. */
  readonly durationMs: number | null;
}

export interface SpecEvidence {
  readonly kind: EvidenceKind;
  readonly path: string;
}

export type SpecResultStatus = 'passed' | 'failed' | 'timeout' | 'skipped';

export interface SpecResult {
  readonly slug: string;
  readonly status: SpecResultStatus;
  /** The run was cancelled; status is `skipped` and no evidence was captured. */
  readonly cancelled: boolean;
  readonly durationMs: number;
  readonly failedStepIndex: number | null;
  /** Redacted. */
  readonly errorMessage: string | null;
  readonly actionHistory: ActionHistoryEntry[];
  /** Redacted page URL at the end of the test. */
  readonly finalUrl: string | null;
  readonly documentStatus: number | null;
  readonly pageErrors: PageErrorRecord[];
  readonly consoleErrors: ConsoleRecord[];
  readonly httpErrors: HttpErrorRecord[];
  readonly transportFailures: TransportFailureRecord[];
  readonly blocked: BlockedRequest[];
  readonly evidence: SpecEvidence[];
}

const CONSOLE_TAIL = 20;
const RESPONSE_POLL_MS = 100;
const SUPPORTED = new Set<StepAction>(SmokeStepActions);

class StepFailure extends Error {
  override readonly name = 'StepFailure';
}

class TestTimeout extends Error {
  override readonly name = 'TestTimeout';
}

function describeTarget(step: Step): string | null {
  switch (step.action) {
    case 'goto':
      return step.path;
    case 'expect_response':
      return `${step.urlPattern} -> ${String(step.status)}`;
    case 'expect_document_status':
      return `${String(step.min)}-${String(step.max)}`;
    default:
      return null;
  }
}

/** Rejects with {@link TestTimeout} or {@link CancelledError} as soon as `signal` aborts. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(asAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(asAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function asAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof TestTimeout ? signal.reason : new CancelledError();
}

interface StepContext {
  readonly page: Page;
  readonly observations: Observations;
  readonly policy: NetworkPolicy;
  readonly opts: RunSpecOptions;
  /** Aborts on cancel or test timeout. */
  readonly signal: AbortSignal;
}

function summarise(count: number, noun: string, first: string | undefined): string {
  const suffix = first === undefined ? '' : `: ${first}`;
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}${suffix}`;
}

/** Distinct failing endpoints listed in a server error message before the rest is counted. */
const MAX_LISTED_SERVER_ERRORS = 5;

/**
 * `"<n> server errors: 500 <url> (x2), 503 <url>"`: every distinct status and URL in order of
 * first failure, so a second failing endpoint on the same page is not hidden behind the first.
 */
function describeServerErrors(errors: readonly HttpErrorRecord[]): string {
  const counts = new Map<string, number>();
  for (const error of errors) {
    const key = `${String(error.status)} ${error.url}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const entries = [...counts].map(([key, count]) =>
    count === 1 ? key : `${key} (x${String(count)})`,
  );
  const listed = entries.slice(0, MAX_LISTED_SERVER_ERRORS);
  const rest = entries.length - listed.length;
  const detail = rest > 0 ? `${listed.join(', ')}, +${String(rest)} more` : listed.join(', ');
  return summarise(errors.length, 'server error', detail);
}

/**
 * Evaluates `check` now and, for a non-zero window, again once the window has passed (SPEC §5.2).
 * The window starts at the later of this assertion's start and the page's last `load`, so every
 * observation step watches for its full window: an earlier assertion never uses up a later one's.
 */
async function observe(
  ctx: StepContext,
  windowMs: number,
  check: () => string | null,
): Promise<void> {
  const started = Date.now();
  const first = check();
  if (first !== null) throw new StepFailure(first);
  if (windowMs === 0) return;
  const anchor = Math.max(started, ctx.observations.loadedAt() ?? started);
  await sleep(anchor + windowMs - Date.now(), ctx.signal);
  const again = check();
  if (again !== null) throw new StepFailure(again);
}

async function executeStep(step: Step, ctx: StepContext): Promise<void> {
  const { page, observations, opts } = ctx;
  switch (step.action) {
    case 'goto': {
      const resolved = opts.originSet.resolveAppPath(step.path, opts.baseUrl);
      if (!resolved.ok) throw new StepFailure(resolved.message);
      await navigate(page, ctx.policy, resolved.url.href, {
        waitUntil: 'load',
        timeout: opts.actionTimeoutMs,
      });
      return;
    }
    case 'expect_document_status': {
      const status = observations.documentStatus();
      if (status === null) throw new StepFailure('No document response was recorded');
      if (status < step.min || status > step.max) {
        throw new StepFailure(
          `Document status ${String(status)} outside ${String(step.min)}-${String(step.max)}`,
        );
      }
      return;
    }
    case 'expect_no_page_errors':
      await observe(ctx, step.windowMs, () => {
        const errors = observations.pageErrors();
        return errors.length === 0
          ? null
          : summarise(errors.length, 'page error', errors[0]?.message);
      });
      return;
    case 'expect_no_console_errors':
      await observe(ctx, step.windowMs, () => {
        const errors = observations.consoleErrors();
        return errors.length === 0
          ? null
          : summarise(errors.length, 'console error', errors[0]?.text);
      });
      return;
    case 'expect_no_server_errors':
      await observe(ctx, step.windowMs, () => {
        const errors = observations.serverErrors();
        return errors.length === 0 ? null : describeServerErrors(errors);
      });
      return;
    case 'expect_response': {
      const deadline = Date.now() + opts.actionTimeoutMs;
      for (;;) {
        const found = observations.responses.some((response) => {
          if (!response.fromOriginSet || response.status !== step.status) return false;
          const url = new URL(response.rawUrl);
          return matchUrlPattern(step.urlPattern, `${url.pathname}${url.search}`);
        });
        if (found) return;
        if (Date.now() >= deadline) {
          throw new StepFailure(`No ${String(step.status)} response matching ${step.urlPattern}`);
        }
        await sleep(RESPONSE_POLL_MS, ctx.signal);
      }
    }
    default:
      throw new StepFailure(`Step ${step.action} is not supported by the smoke runner`);
  }
}

function baseResult(spec: TestSpec, started: number): SpecResult {
  return {
    slug: spec.slug,
    status: 'skipped',
    cancelled: false,
    durationMs: Date.now() - started,
    failedStepIndex: null,
    errorMessage: null,
    actionHistory: [],
    finalUrl: null,
    documentStatus: null,
    pageErrors: [],
    consoleErrors: [],
    httpErrors: [],
    transportFailures: [],
    blocked: [],
    evidence: [],
  };
}

export async function runSpec(
  pool: BrowserPool,
  spec: TestSpec,
  opts: RunSpecOptions,
): Promise<SpecResult> {
  const started = Date.now();
  const { redactor } = opts;
  const unsupported = spec.steps.find((step) => !SUPPORTED.has(step.action));
  if (unsupported !== undefined) {
    return {
      ...baseResult(spec, started),
      errorMessage: `Step ${unsupported.action} is not supported by the smoke runner`,
    };
  }

  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort(new TestTimeout(`Test exceeded ${String(opts.testTimeoutMs)} ms`));
  }, opts.testTimeoutMs);
  const signal = AbortSignal.any([opts.signal, timeout.signal]);

  try {
    return await pool.withContext(
      async (context, policy) => {
        const observations = observeContext(context, redactor, opts.originSet);
        const page = await context.newPage();
        observations.track(page);
        const ctx: StepContext = { page, observations, policy, opts, signal };
        const history: ActionHistoryEntry[] = [];

        let failedStepIndex: number | null = null;
        let failure: string | null = null;
        let timedOut = false;
        for (const [index, step] of spec.steps.entries()) {
          const target = describeTarget(step);
          const entry = {
            stepIndex: index,
            action: step.action,
            target: target === null ? null : redactor.redact(target),
          };
          const stepStarted = Date.now();
          history.push({ t: stepStarted, phase: 'before', ok: null, durationMs: null, ...entry });
          let ok = true;
          try {
            await raceAbort(executeStep(step, ctx), signal);
          } catch (error) {
            if (opts.signal.aborted || pool.closed) throw new CancelledError();
            ok = false;
            timedOut = error instanceof TestTimeout;
            failedStepIndex = index;
            failure = redactor.redact(errorMessage(error));
          }
          const now = Date.now();
          history.push({ t: now, phase: 'after', ok, durationMs: now - stepStarted, ...entry });
          if (!ok) break;
        }

        const status: SpecResultStatus =
          failure === null ? 'passed' : timedOut ? 'timeout' : 'failed';
        const evidence =
          status === 'passed'
            ? []
            : await captureEvidence(page, observations, spec.slug, opts, failure ?? '');
        await observations.settle(500);
        return {
          ...baseResult(spec, started),
          status,
          failedStepIndex,
          errorMessage: failure,
          actionHistory: history,
          finalUrl: logUrl(page.url(), redactor),
          documentStatus: observations.documentStatus(),
          pageErrors: observations.pageErrors(),
          consoleErrors: observations.consoleErrors(),
          httpErrors: [...observations.httpErrors],
          transportFailures: [...observations.transportFailures],
          blocked: policy.blocked.map((blocked) => ({
            ...blocked,
            url: redactor.redact(blocked.url),
            ...(blocked.redirectTo === undefined
              ? {}
              : { redirectTo: redactor.redact(blocked.redirectTo) }),
          })),
          evidence,
          durationMs: Date.now() - started,
        };
      },
      {
        originSet: opts.originSet,
        signal: opts.signal,
        ...(opts.storageState === undefined ? {} : { storageState: opts.storageState }),
      },
    );
  } catch (error) {
    // A closed pool means the run is shutting down: the test was cancelled, not failed.
    if (
      opts.signal.aborted ||
      error instanceof CancelledError ||
      error instanceof BrowserPoolClosedError
    ) {
      return { ...baseResult(spec, started), cancelled: true, errorMessage: 'Cancelled' };
    }
    return {
      ...baseResult(spec, started),
      status: 'failed',
      errorMessage: redactor.redact(errorMessage(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Writes the failure bundle; every text file is redacted as a whole before it is written. */
async function captureEvidence(
  page: Page,
  observations: Observations,
  slug: string,
  opts: RunSpecOptions,
  failure: string,
): Promise<SpecEvidence[]> {
  const { redactor, evidence: writer } = opts;
  // The slug becomes a folder name: only the DSL's slug alphabet is accepted.
  const dir = TestSpecSlugSchema.safeParse(slug).success ? slug : 'invalid-slug';
  const evidence: SpecEvidence[] = [];
  const timeoutMs = opts.actionTimeoutMs;
  /** A file that cannot be written safely is left out; the other evidence still stands. */
  const save = async (kind: EvidenceKind, write: () => Promise<string>): Promise<void> => {
    try {
      evidence.push({ kind, path: await write() });
    } catch {
      // Refused by the evidence writer (redirected path) or a write error.
    }
  };

  const screenshot = await captureScreenshot(page, opts.originSet, timeoutMs);
  if (screenshot !== null) {
    await save('screenshot', () => writer.write([dir, 'screenshot.jpg'], screenshot));
  }

  if (opts.originSet.has(page.url())) {
    let snapshot: string | undefined;
    try {
      snapshot = await page.locator('body').ariaSnapshot({ timeout: timeoutMs });
    } catch {
      // No snapshot (page closed or not rendered); the other evidence still stands.
    }
    if (snapshot !== undefined) {
      const text = snapshot;
      await save('aria_snapshot', () =>
        writer.writeRedactedText([dir, 'aria.yaml'], text, redactor),
      );
    }
  }

  await observations.settle(1000);
  const files: [EvidenceKind, string, unknown][] = [
    [
      'console',
      'console.json',
      {
        url: logUrl(page.url(), redactor),
        failure,
        lines: observations.console().slice(-CONSOLE_TAIL),
      },
    ],
  ];
  const pageErrors = observations.pageErrors();
  if (pageErrors.length > 0) {
    files.push(['page_error', 'page-errors.json', pageErrors]);
  }
  if (observations.httpErrors.length > 0) {
    files.push(['http_response', 'http-responses.json', observations.httpErrors]);
  }
  if (observations.transportFailures.length > 0) {
    files.push(['transport_failure', 'transport-failures.json', observations.transportFailures]);
  }
  for (const [kind, name, value] of files) {
    await save(kind, () => writer.writeRedactedJson([dir, name], value, redactor));
  }
  return evidence;
}
