import {
  matchUrlPattern,
  type EvidenceKind,
  type Locator as DslLocator,
  type Step,
  type StepAction,
  type TestSpec,
  TestSpecSlugSchema,
} from '@verdict/shared';
import type { Locator, Page } from 'playwright';
import type { BlockedRequest, NetworkPolicy, OriginSet } from '../network/index.js';
import type { Redactor } from '../security/index.js';
import { CancelledError, errorMessage, sleep } from './abort.js';
import { captureScreenshot, type EvidenceWriter } from './evidence.js';
import {
  FILL_REDACTION_MARKER,
  FillSecrets,
  looksLikeSecretField,
  looksLikeSecretFieldText,
  type FieldTraits,
} from './fill-secrets.js';
import {
  captureFingerprint,
  type ElementFingerprint,
  type StepFingerprint,
} from './fingerprint.js';
import { buildLocator, describeLocator, hasExactVariant, locatorText } from './locators.js';
import { followPageRedirects, navigate, type RedirectFollower } from './navigate.js';
import { logUrl, redactCapped } from './redaction.js';
import {
  observeContext,
  type ConsoleRecord,
  type HttpErrorRecord,
  type Observations,
  type PageErrorRecord,
  type TransportFailureRecord,
} from './observer.js';
import { BrowserPoolClosedError, type BrowserPool, type StorageState } from './pool.js';
import {
  attemptHeal,
  describeLocatorUpdate,
  type HealRecord,
  type LocatorUpdateNote,
} from './self-heal.js';

// SpecRunner (SPEC §5.2): every TestSpec step except the internal `api_get`. Listeners are
// installed on the context before its first page exists; every step is recorded in the
// ActionHistory before and after it runs; a failing or timed-out test leaves redacted evidence.
// Each step is bounded by `actionTimeoutMs`, the whole test by `testTimeoutMs`. Values typed into
// secret fields are masked everywhere (see `fill-secrets.ts`). Every element a locator step
// resolves is fingerprinted; the fingerprints of a passing test are returned for self-heal. A
// locator that resolves to nothing visible is healed (SPEC §9.2, `self-heal.ts`) only when the
// caller passes the last passing fingerprint of that step; otherwise it fails its step.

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
  /**
   * Session state for specs that require authentication (the state file's path, or the state
   * itself); without it they are skipped.
   */
  readonly storageState?: string | StorageState;
  /**
   * Fingerprints of the last passing run of this spec revision (or of its predecessor for
   * unchanged steps), by step index. Without one, a step whose locator matches nothing fails.
   */
  readonly healFingerprints?: readonly StepFingerprint[];
  /** Attempt number (1 by default); attempt `n > 1` writes its evidence to `<slug>/attempt-<n>/`. */
  readonly attempt?: number;
}

export interface ActionHistoryEntry {
  /** Epoch milliseconds. */
  readonly t: number;
  readonly phase: 'before' | 'after';
  readonly stepIndex: number;
  readonly action: StepAction;
  /**
   * Redacted description of the step's target (path, pattern, locator), if it has one. A `fill`
   * value is shown only for a successful fill of a field that is not secret.
   */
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

/** Why a spec was skipped without opening a browser context. */
export type SpecSkipReason = 'auth_unavailable' | 'unsupported_step';

export interface SpecResult {
  readonly slug: string;
  readonly status: SpecResultStatus;
  /** The run was cancelled; status is `skipped` and no evidence was captured. */
  readonly cancelled: boolean;
  /** Set when the spec was skipped before it ran (not when it was cancelled). */
  readonly skipReason?: SpecSkipReason;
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
  /**
   * Fingerprints of the elements the locator steps resolved; set by `runSpec` for a passing test
   * only (store them against the result and its spec revision, `locator_fingerprints`).
   */
  readonly fingerprints?: StepFingerprint[];
  /** `true` when a locator was healed and the test passed ("passed with heal"). */
  readonly healed?: boolean;
  /** The healed steps of a passing test: the proposal for the next spec revision. */
  readonly heals?: HealRecord[];
  /** Set when a locator could not be healed: the "locator update needed" note. */
  readonly locatorUpdate?: LocatorUpdateNote | null;
}

const CONSOLE_TAIL = 20;
const POLL_MS = 100;
/** The text an `expect_text` failure quotes from the element it found. */
const FOUND_TEXT_MAX = 200;
/** `api_get` is executed by the OpenAPI smoke stage (SPEC §9.4), not in a browser page. */
const UNSUPPORTED = new Set<StepAction>(['api_get']);

class StepFailure extends Error {
  override readonly name = 'StepFailure';
}

/** The step's locator resolved to no visible element: the one failure self-heal can address. */
class NoVisibleMatch extends StepFailure {}

class TestTimeout extends Error {
  override readonly name = 'TestTimeout';
}

function isPlaywrightTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

function firstLine(text: string): string {
  const end = text.indexOf('\n');
  return (end < 0 ? text : text.slice(0, end)).trim();
}

/**
 * The step's target for the ActionHistory, before redaction. `fillOk` is whether the fill
 * succeeded: a value is shown only then, and only for a field that is not secret.
 */
function describeTarget(step: Step, secrets: FillSecrets, fillOk: boolean): string | null {
  switch (step.action) {
    case 'goto':
      return step.path;
    case 'click':
    case 'expect_visible':
      return describeLocator(step.target);
    case 'fill': {
      const shown = fillOk && !secrets.has(step.value);
      return `${describeLocator(step.target)} = ${shown ? JSON.stringify(step.value) : FILL_REDACTION_MARKER}`;
    }
    case 'select':
      return `${describeLocator(step.target)} = ${JSON.stringify(step.value)}`;
    case 'expect_text':
      return `${describeLocator(step.target)} has ${JSON.stringify(step.text)}`;
    case 'press':
      return step.key;
    case 'wait_for_url':
    case 'expect_url':
      return step.pattern;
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

/** What a test collects across its steps. */
interface RunState {
  readonly fingerprints: StepFingerprint[];
  readonly heals: HealRecord[];
  locatorUpdate: LocatorUpdateNote | null;
}

interface StepContext {
  readonly page: Page;
  readonly observations: Observations;
  readonly policy: NetworkPolicy;
  readonly follower: RedirectFollower;
  readonly secrets: FillSecrets;
  /** The run's redactor extended with the test's secret fill values. */
  readonly redactor: Redactor;
  readonly opts: RunSpecOptions;
  /** Aborts on cancel or test timeout. */
  readonly signal: AbortSignal;
  readonly healFingerprints: ReadonlyMap<number, ElementFingerprint>;
  readonly state: RunState;
}

/** Time left until `deadline`, at least 1 ms (Playwright treats 0 as "no timeout"). */
function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now());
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

/** Re-evaluates `check` until it holds or `deadline` passes; returns whether it held. */
async function poll(ctx: StepContext, deadline: number, check: () => boolean): Promise<boolean> {
  for (;;) {
    if (check()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(POLL_MS, deadline - Date.now()), ctx.signal);
  }
}

/** `pathname + search` of an OriginSet URL that matches `pattern` (SPEC §5.1). */
function urlMatches(ctx: StepContext, url: string, pattern: string): boolean {
  if (!URL.canParse(url) || !ctx.opts.originSet.has(url)) return false;
  const parsed = new URL(url);
  return matchUrlPattern(pattern, `${parsed.pathname}${parsed.search}`);
}

/** The page's path for a failure message (no origin, credentials or fragment). */
function currentPath(page: Page): string {
  const url = page.url();
  if (!URL.canParse(url)) return url;
  const parsed = new URL(url);
  return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    ? `${parsed.pathname}${parsed.search}`
    : `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

/** Waits until `locator` (already narrowed to visible elements) has a match. */
async function waitVisible(
  ctx: StepContext,
  locator: Locator,
  target: DslLocator,
  deadline: number,
): Promise<void> {
  try {
    await locator.first().waitFor({ state: 'visible', timeout: remaining(deadline) });
  } catch (error) {
    if (!isPlaywrightTimeout(error)) throw error;
    throw new NoVisibleMatch(
      `No visible element matches ${describeLocator(target)} within ${String(ctx.opts.actionTimeoutMs)} ms`,
    );
  }
}

/**
 * The one visible element `target` names. An ambiguous label, placeholder or text locator is
 * narrowed to its exact match; an element that is still ambiguous fails the step.
 */
async function resolveOne(
  ctx: StepContext,
  target: DslLocator,
  deadline: number,
): Promise<Locator> {
  const visible = buildLocator(ctx.page, target).filter({ visible: true });
  await waitVisible(ctx, visible, target, deadline);
  const count = await visible.count();
  if (count <= 1) return visible;
  if (hasExactVariant(target)) {
    const exact = buildLocator(ctx.page, target, true).filter({ visible: true });
    if ((await exact.count()) === 1) return exact;
  }
  throw new StepFailure(`${describeLocator(target)} matches ${String(count)} visible elements`);
}

/** Runs a Playwright action and turns its error into a one-line step failure. */
async function act(verb: string, target: DslLocator, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (error instanceof StepFailure) throw error;
    throw new StepFailure(
      `${verb} ${describeLocator(target)} failed: ${firstLine(errorMessage(error))}`,
    );
  }
}

/** The part of a DOM element the runner reads in the page (core is compiled without the DOM lib). */
interface FieldElement {
  readonly id: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

async function fieldTraits(field: Locator, deadline: number): Promise<FieldTraits> {
  return field.evaluate(
    (element: FieldElement) => ({
      type: element.getAttribute('type') ?? '',
      autocomplete: element.getAttribute('autocomplete') ?? '',
      name: element.getAttribute('name') ?? '',
      id: element.id,
    }),
    undefined,
    { timeout: remaining(deadline) },
  );
}

async function fill(
  ctx: StepContext,
  field: Locator,
  target: DslLocator,
  value: string,
  deadline: number,
): Promise<void> {
  await act('fill', target, async () => {
    if (looksLikeSecretField(await fieldTraits(field, deadline))) ctx.secrets.add(value);
    if (ctx.secrets.has(value)) {
      // Painted over in every screenshot, like a password input (SPEC §11.1).
      await field.evaluate(
        (element: FieldElement) => {
          element.setAttribute('data-verdict-mask', '');
        },
        undefined,
        { timeout: remaining(deadline) },
      );
    }
    await field.fill(value, { timeout: remaining(deadline) });
  });
}

/** The first visible element `target` names that contains `text`. */
async function resolveWithText(
  ctx: StepContext,
  target: DslLocator,
  text: string,
  deadline: number,
): Promise<Locator> {
  const visible = buildLocator(ctx.page, target).filter({ visible: true });
  const match = visible.filter({ hasText: text }).first();
  try {
    await match.waitFor({ state: 'visible', timeout: remaining(deadline) });
    return match;
  } catch (error) {
    if (!isPlaywrightTimeout(error)) throw error;
  }
  const description = describeLocator(target);
  if ((await visible.count()) === 0) {
    throw new NoVisibleMatch(
      `No visible element matches ${description} within ${String(ctx.opts.actionTimeoutMs)} ms`,
    );
  }
  let found = '';
  try {
    found = (await visible.first().innerText({ timeout: POLL_MS * 5 })).replace(/\s+/g, ' ');
  } catch {
    // The element went away; the message names what was expected.
  }
  throw new StepFailure(
    `${description} does not contain ${JSON.stringify(text)}; found ${JSON.stringify(
      redactCapped(found.trim(), ctx.redactor, FOUND_TEXT_MAX),
    )}`,
  );
}

/** Reading a fingerprint never holds a step up for longer than this. */
const FINGERPRINT_TIMEOUT_MS = 1000;

type Resolve = (target: DslLocator, deadline: number) => Promise<Locator>;
type Act = (element: Locator, target: DslLocator, deadline: number) => Promise<void>;

/**
 * Resolves the element of locator step `index`, fingerprints it and runs `run` on it. When the
 * locator matches no visible element and the last passing fingerprint of the step is known, the
 * step is healed (SPEC §9.2): it continues with the proposed locator, or fails with
 * "locator update needed".
 */
async function locatorStep(
  ctx: StepContext,
  index: number,
  target: DslLocator,
  deadline: number,
  resolve: Resolve,
  run: Act = () => Promise.resolve(),
): Promise<void> {
  let element: Locator;
  let used = target;
  let until = deadline;
  try {
    element = await resolve(target, deadline);
  } catch (error) {
    const fingerprint = ctx.healFingerprints.get(index);
    if (!(error instanceof NoVisibleMatch) || fingerprint === undefined) throw error;
    until = Date.now() + ctx.opts.actionTimeoutMs;
    const outcome = await attemptHeal(ctx.page, index, target, fingerprint, ctx.redactor, until);
    if (!outcome.ok) {
      ctx.state.locatorUpdate = outcome.note;
      throw new StepFailure(`${error.message}; ${describeLocatorUpdate(outcome.note)}`);
    }
    used = outcome.record.newLocator;
    try {
      element = await resolve(used, until);
    } catch (healedError) {
      throw new StepFailure(
        `${errorMessage(healedError)} (healed from ${describeLocator(target)})`,
      );
    }
    ctx.state.heals.push(outcome.record);
  }
  // Read before the action: a click can navigate away from the element.
  const fingerprint = await captureFingerprint(
    element,
    ctx.redactor,
    Math.min(FINGERPRINT_TIMEOUT_MS, remaining(until)),
  );
  try {
    await run(element, used, until);
  } catch (error) {
    if (used === target) throw error;
    throw new StepFailure(`${errorMessage(error)} (healed from ${describeLocator(target)})`);
  }
  if (fingerprint !== null) ctx.state.fingerprints.push({ stepIndex: index, fingerprint });
}

async function executeStep(step: Step, index: number, ctx: StepContext): Promise<void> {
  const { page, observations, opts } = ctx;
  const deadline = Date.now() + opts.actionTimeoutMs;
  const one: Resolve = (target, until) => resolveOne(ctx, target, until);
  // A follow-up navigation started by the previous step settles before this one runs.
  await ctx.follower.idle(opts.actionTimeoutMs);
  switch (step.action) {
    case 'goto': {
      const resolved = opts.originSet.resolveAppPath(step.path, opts.baseUrl);
      if (!resolved.ok) throw new StepFailure(resolved.message);
      await ctx.follower.own(() =>
        navigate(page, ctx.policy, resolved.url.href, {
          waitUntil: 'load',
          timeout: opts.actionTimeoutMs,
        }),
      );
      return;
    }
    case 'click':
      await locatorStep(ctx, index, step.target, deadline, one, (element, target, until) =>
        act('click', target, () => element.click({ timeout: remaining(until) })),
      );
      return;
    case 'fill':
      await locatorStep(ctx, index, step.target, deadline, one, (element, target, until) =>
        fill(ctx, element, target, step.value, until),
      );
      return;
    case 'select':
      await locatorStep(ctx, index, step.target, deadline, one, (element, target, until) =>
        act('select', target, async () => {
          await element.selectOption(step.value, { timeout: remaining(until) });
        }),
      );
      return;
    case 'press':
      await page.keyboard.press(step.key);
      return;
    case 'wait_for_url':
      try {
        await page.waitForURL((url) => urlMatches(ctx, url.href, step.pattern), {
          timeout: remaining(deadline),
          waitUntil: 'load',
        });
      } catch (error) {
        if (!isPlaywrightTimeout(error)) throw error;
        throw new StepFailure(
          `URL did not match ${step.pattern} within ${String(opts.actionTimeoutMs)} ms; the page is at ${currentPath(page)}`,
        );
      }
      return;
    case 'expect_url':
      if (!(await poll(ctx, deadline, () => urlMatches(ctx, page.url(), step.pattern)))) {
        throw new StepFailure(
          `Expected a URL matching ${step.pattern}; the page is at ${currentPath(page)}`,
        );
      }
      return;
    case 'expect_visible':
      await locatorStep(ctx, index, step.target, deadline, async (target, until) => {
        const visible = buildLocator(page, target).filter({ visible: true });
        await waitVisible(ctx, visible, target, until);
        return visible.first();
      });
      return;
    case 'expect_text':
      await locatorStep(ctx, index, step.target, deadline, (target, until) =>
        resolveWithText(ctx, target, step.text, until),
      );
      return;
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
      const found = await poll(ctx, deadline, () =>
        observations.responses.some(
          (response) =>
            response.fromOriginSet &&
            response.status === step.status &&
            urlMatches(ctx, response.rawUrl, step.urlPattern),
        ),
      );
      if (!found) {
        throw new StepFailure(`No ${String(step.status)} response matching ${step.urlPattern}`);
      }
      return;
    }
    case 'api_get':
      throw new StepFailure('Step api_get is not supported by the browser runner');
  }
}

/** Fill values known to be secret before the test runs: by their locator or the redactor. */
function knownSecrets(spec: TestSpec, redactor: Redactor): FillSecrets {
  const secrets = new FillSecrets();
  for (const step of spec.steps) {
    if (step.action !== 'fill') continue;
    if (
      looksLikeSecretFieldText(locatorText(step.target)) ||
      redactor.redact(step.value) !== step.value
    ) {
      secrets.add(step.value);
    }
  }
  return secrets;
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
    fingerprints: [],
    healed: false,
    heals: [],
    locatorUpdate: null,
  };
}

/** The most recent fingerprint per step. */
function fingerprintsByStep(
  list: readonly StepFingerprint[] | undefined,
): Map<number, ElementFingerprint> {
  const map = new Map<number, ElementFingerprint>();
  for (const { stepIndex, fingerprint } of list ?? []) map.set(stepIndex, fingerprint);
  return map;
}

export async function runSpec(
  pool: BrowserPool,
  spec: TestSpec,
  opts: RunSpecOptions,
): Promise<SpecResult> {
  const started = Date.now();
  const unsupported = spec.steps.find((step) => UNSUPPORTED.has(step.action));
  if (unsupported !== undefined) {
    return {
      ...baseResult(spec, started),
      skipReason: 'unsupported_step',
      errorMessage: `Step ${unsupported.action} is not supported by the browser runner`,
    };
  }
  if (spec.requiresAuth && opts.storageState === undefined) {
    return {
      ...baseResult(spec, started),
      skipReason: 'auth_unavailable',
      errorMessage: 'The test requires authentication and no session state is available',
    };
  }

  const secrets = knownSecrets(spec, opts.redactor);
  const redactor = secrets.redactor(opts.redactor);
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
        const follower = followPageRedirects(page, policy, { timeoutMs: opts.actionTimeoutMs });
        const ctx: StepContext = {
          page,
          observations,
          policy,
          follower,
          secrets,
          redactor,
          opts,
          signal,
          healFingerprints: fingerprintsByStep(opts.healFingerprints),
          state: { fingerprints: [], heals: [], locatorUpdate: null },
        };
        const history: ActionHistoryEntry[] = [];

        let failedStepIndex: number | null = null;
        let failure: string | null = null;
        let timedOut = false;
        try {
          for (const [index, step] of spec.steps.entries()) {
            const stepStarted = Date.now();
            let ok = true;
            try {
              await raceAbort(executeStep(step, index, ctx), signal);
            } catch (error) {
              if (opts.signal.aborted || pool.closed) throw new CancelledError();
              ok = false;
              timedOut = error instanceof TestTimeout;
              failedStepIndex = index;
              const problem = step.action === 'goto' ? null : follower.lastProblem();
              const text = errorMessage(error);
              failure = redactor.redact(problem === null ? text : `${text} (${problem})`);
            }
            // Both entries are written once the step is over: whether a fill value is secret
            // can depend on the field it resolved to.
            const heal = ctx.state.heals.find((record) => record.stepIndex === index);
            const described = describeTarget(step, secrets, ok);
            const target =
              heal === undefined || described === null
                ? described
                : `${described} (healed to ${describeLocator(heal.newLocator)})`;
            const entry = {
              stepIndex: index,
              action: step.action,
              target: target === null ? null : redactor.redact(target),
            };
            const now = Date.now();
            history.push(
              { t: stepStarted, phase: 'before', ok: null, durationMs: null, ...entry },
              { t: now, phase: 'after', ok, durationMs: now - stepStarted, ...entry },
            );
            if (!ok) break;
          }
        } finally {
          follower.dispose();
        }

        const status: SpecResultStatus =
          failure === null ? 'passed' : timedOut ? 'timeout' : 'failed';
        const evidence =
          status === 'passed'
            ? []
            : await captureEvidence(
                page,
                observations,
                spec.slug,
                { ...opts, redactor },
                failure ?? '',
              );
        const passed = status === 'passed';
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
          // The policy redacts each URL as a whole before it caps it.
          blocked: [...policy.blocked],
          evidence,
          durationMs: Date.now() - started,
          fingerprints: passed ? ctx.state.fingerprints : [],
          healed: passed && ctx.state.heals.length > 0,
          heals: passed ? ctx.state.heals : [],
          locatorUpdate: ctx.state.locatorUpdate,
        };
      },
      {
        originSet: opts.originSet,
        signal: opts.signal,
        redact: (text) => redactor.redact(text),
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
  const slugDir = TestSpecSlugSchema.safeParse(slug).success ? slug : 'invalid-slug';
  const attempt = Math.floor(opts.attempt ?? 1);
  const dir = attempt > 1 ? [slugDir, `attempt-${String(attempt)}`] : [slugDir];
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
    await save('screenshot', () => writer.write([...dir, 'screenshot.jpg'], screenshot));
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
        writer.writeRedactedText([...dir, 'aria.yaml'], text, redactor),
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
    await save(kind, () => writer.writeRedactedJson([...dir, name], value, redactor));
  }
  return evidence;
}
