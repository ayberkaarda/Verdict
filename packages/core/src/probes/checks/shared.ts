// Helpers every probe check shares: how a stop (budget, deadline, cancel) ends a check with what
// it found so far, how a single refused or failed request is skipped, and the target and page
// heuristics several probes need.

import type { ProbeId } from '@verdict/shared';
import {
  ProbeRefusedError,
  type ProbeCandidate,
  type ProbeCheckContext,
  type ProbeCheckOutcome,
  type ProbeCheckNotRunReason,
  type ProbeGetOptions,
  type ProbeResponse,
  type ProbeStopReason,
  type ProbeSurface,
} from '../types.js';
import { inspectable } from '../markers.js';

/** Thrown inside a check to end it early with a stop reason. */
export class ProbeStop extends Error {
  override readonly name = 'ProbeStop';
  constructor(readonly reason: ProbeStopReason) {
    super(`probe stopped: ${reason}`);
  }
}

/** `cancelled` when the run was cancelled, otherwise `deadline` (PROBING or run deadline). */
export function abortReason(signal: AbortSignal): 'deadline' | 'cancelled' {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === 'RunCancelled' ? 'cancelled' : 'deadline';
}

/** The stop reason an error stands for, or null when it is an ordinary failure. */
export function stopReasonOf(error: unknown, signal: AbortSignal): ProbeStopReason | null {
  if (error instanceof ProbeStop) return error.reason;
  if (error instanceof ProbeRefusedError && error.code === 'budget') return 'budget';
  if (signal.aborted) return abortReason(signal);
  return null;
}

/**
 * The outcome of a probe login that did not succeed. Without credentials or a login page the probe
 * cannot run (`not_run`); a login that was tried and failed leaves the probe's targets uncovered
 * (`incomplete` without a stop reason, so the security score shows partial).
 */
export function loginNotDone<P extends ProbeId>(
  context: ProbeCheckContext<P>,
  reason: 'no_credentials' | 'no_login_page' | 'login_failed',
): ProbeCheckOutcome {
  if (reason !== 'login_failed') return notRun(reason);
  context.log('warn', context.redact(`${context.probe}: the probe login failed; not covered`));
  return { status: 'incomplete', candidates: [] };
}

/** A `not_run` outcome. */
export function notRun(reason: ProbeCheckNotRunReason): ProbeCheckOutcome {
  return { status: 'not_run', reason, candidates: [] };
}

/** Responses and transport failures of the HTTP requests of one check run. */
interface Coverage {
  responses: number;
  failures: number;
}

const coverage = new WeakMap<object, Coverage>();

function coverageOf(context: object): Coverage {
  let entry = coverage.get(context);
  if (entry === undefined) {
    entry = { responses: 0, failures: 0 };
    coverage.set(context, entry);
  }
  return entry;
}

/** HTTP requests of this check run that failed in transport (no response) so far. */
export function transportFailures(context: object): number {
  return coverageOf(context).failures;
}

/**
 * Runs the body of a check: candidates pushed to `found` are kept when a budget, deadline or
 * cancel stop ends it early (`incomplete` with the reason); a `not_run` returned by the body is
 * passed through. A body that ran to the end although every HTTP request failed in transport did
 * not cover its targets: `incomplete` without a stop reason.
 */
export async function guarded<P extends ProbeId>(
  context: ProbeCheckContext<P>,
  body: (found: ProbeCandidate[]) => Promise<ProbeCheckOutcome | undefined>,
): Promise<ProbeCheckOutcome> {
  const found: ProbeCandidate[] = [];
  try {
    if (context.budget.signal.aborted) throw new ProbeStop(abortReason(context.budget.signal));
    const early = await body(found);
    if (early !== undefined) return early;
    const { responses, failures } = coverageOf(context);
    if (failures > 0 && responses === 0) {
      context.log(
        'warn',
        context.redact(`${context.probe}: every request failed; the probe covered no target`),
      );
      return { status: 'incomplete', candidates: found };
    }
    return { status: 'completed', candidates: found };
  } catch (error) {
    const reason = stopReasonOf(error, context.budget.signal);
    if (reason === null) throw error;
    return { status: 'incomplete', reason, candidates: found };
  }
}

/**
 * One GET or HEAD. A stop (budget, abort) propagates; a refused target (out of scope, wrong
 * session origin) or a transport failure is logged and gives null, so the check moves on.
 */
export async function tryGet<P extends ProbeId>(
  context: ProbeCheckContext<P>,
  url: string,
  options?: ProbeGetOptions,
): Promise<ProbeResponse | null> {
  if (context.budget.signal.aborted) throw new ProbeStop(abortReason(context.budget.signal));
  if (context.budget.remaining() <= 0) throw new ProbeStop('budget');
  const counted = coverageOf(context);
  try {
    const response = await context.http.get(url, options);
    counted.responses += 1;
    return response;
  } catch (error) {
    if (stopReasonOf(error, context.budget.signal) !== null) throw error;
    if (!(error instanceof ProbeRefusedError)) counted.failures += 1;
    const why =
      error instanceof ProbeRefusedError ? `refused (${error.code})` : 'failed (no response)';
    context.log('info', context.redact(`${context.probe}: request ${why}: ${url}`));
    return null;
  }
}

/** Throws a stop before a browser action when the budget or the time is spent. */
export function ensureBudget<P extends ProbeId>(context: ProbeCheckContext<P>): void {
  if (context.budget.signal.aborted) throw new ProbeStop(abortReason(context.budget.signal));
  if (context.budget.remaining() <= 0) throw new ProbeStop('budget');
}

// ---------------------------------------------------------------------------------------------
// URLs and targets

/** `origin + pathname` of a URL (the unmasked structural target; to-findings masks it). */
export function pathTarget(url: URL): string {
  return url.origin + url.pathname;
}

/** A path for observations: pathname and, when present, the query parameter names. */
export function displayPath(url: URL): string {
  const names = [...new Set([...url.searchParams.keys()])];
  return names.length === 0 ? url.pathname : `${url.pathname}?${names.join('&')}`;
}

/** Input types whose value a GET form sends as free text. */
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'textarea']);
const SKIPPED_INPUT_TYPES = new Set([
  'password',
  'file',
  'submit',
  'button',
  'reset',
  'image',
  'checkbox',
  'radio',
]);

/** One query parameter of one URL the parameterised probes may set. */
export interface ParamTarget {
  /** The URL with every other parameter as found (forms: empty values). */
  readonly url: URL;
  readonly param: string;
  /** The parameter comes from a free-text input or a link (not a hidden form field). */
  readonly text: boolean;
}

/**
 * Words that name an action rather than a resource. A GET whose path segment, parameter name or
 * parameter value is one of them (or whose parameter is `action`, `op`, `do`, `cmd`) may change
 * state, so the probes never replay or mutate it.
 */
const ACTION_WORD =
  /^(?:delete|remove|destroy|cancel|revoke|approve|reject|pay|purchase|checkout|transfer|send|unsubscribe|subscribe|reset|disable|enable|archive|toggle|logout|signout|logoff|confirm|activate|deactivate|ban|block|unblock|refund|withdraw|void|clear|empty|drop|purge|wipe|kill|stop|restart|shutdown|execute|run|trigger|publish|unpublish|accept|decline|invite|follow|unfollow|like|unlike|vote|mark|move|copy|rename|update|edit|create|add|set|save|submit)(?:e?s|e?d|ing)?$/i;
const ACTION_PARAM = /^(?:action|op|operation|do|cmd|command|method|verb|task)$/i;

function hasActionWord(text: string): boolean {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // Keep the raw text.
  }
  return decoded
    .slice(0, 512)
    .split(/[^A-Za-z]+/)
    .some((token) => token !== '' && ACTION_WORD.test(token));
}

/** A path segment that names one record: a numeric id or a UUID. */
const RECORD_ID = /^(?:\d{1,20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * Whether a path goes on after a record id (`/orders/12/buy`): the segment after it names a
 * sub-resource or an action on that record, and no word list can tell which.
 */
function continuesAfterRecordId(pathname: string): boolean {
  const segments = pathname.split('/');
  const id = segments.findIndex((segment) => RECORD_ID.test(segment));
  return id !== -1 && segments.slice(id + 1).some((segment) => segment !== '');
}

/**
 * Whether a GET to `url` may change state (see `ACTION_WORD`, and a path that goes on after a
 * record id); such URLs are never probed.
 */
export function isStateChanging(url: URL, fieldNames: readonly string[] = []): boolean {
  if (continuesAfterRecordId(url.pathname)) return true;
  if (url.pathname.split('/').some((segment) => hasActionWord(segment))) return true;
  for (const [name, value] of url.searchParams) {
    if (ACTION_PARAM.test(name) || hasActionWord(name) || hasActionWord(value)) return true;
  }
  return fieldNames.some((name) => ACTION_PARAM.test(name) || hasActionWord(name));
}

/**
 * Every (URL, parameter) pair of the surface's same-origin query links and GET forms that are in
 * scope, links first, deduplicated by origin, pathname and parameter.
 */
export function paramTargets(
  surface: ProbeSurface,
  inScope: (url: URL) => boolean,
): readonly ParamTarget[] {
  const out: ParamTarget[] = [];
  const seen = new Set<string>();
  const add = (url: URL, param: string, text: boolean): void => {
    const key = `${url.origin}${url.pathname}\n${param}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ url, param, text });
  };
  for (const link of surface.queryLinks) {
    const url = URL.parse(link.url);
    if (url === null || !inScope(url) || isStateChanging(url, link.params)) continue;
    for (const param of link.params) add(url, param, true);
  }
  for (const form of surface.forms) {
    if (form.method !== 'GET' || form.hasPassword) continue;
    const action = URL.parse(form.action);
    if (action === null || !inScope(action)) continue;
    action.hash = '';
    const fields = form.inputs.filter((field) => !SKIPPED_INPUT_TYPES.has(field.type));
    const names = form.inputs.map((field) => field.name);
    if (isStateChanging(action, names)) continue;
    const base = new URL(action.href);
    base.search = '';
    for (const field of fields) base.searchParams.set(field.name, '');
    for (const field of fields) {
      add(new URL(base.href), field.name, TEXT_INPUT_TYPES.has(field.type));
    }
  }
  return out;
}

/** A copy of `url` with `param` set to `value`. */
export function withParam(url: URL, param: string, value: string): URL {
  const next = new URL(url.href);
  next.searchParams.set(param, value);
  next.hash = '';
  return next;
}

// ---------------------------------------------------------------------------------------------
// Responses

export function isSuccess(status: number | null): boolean {
  return status !== null && status >= 200 && status < 300;
}

export function isRedirect(status: number | null): boolean {
  return status !== null && status >= 300 && status < 400;
}

// Bounded quantifiers over classes that exclude the next literal: linear on hostile bodies.
const PASSWORD_INPUT = /<input\b[^<>]{0,500}?\btype\s{0,5}=\s{0,5}["']?password\b/i;

/** The page is a login form (it has a password input). */
export function looksLikeLoginPage(text: string): boolean {
  return PASSWORD_INPUT.test(inspectable(text));
}

/** The anonymous response refuses the page: 401, 403, any redirect, or a login form. */
export function refusesAnonymous(response: ProbeResponse): boolean {
  if (response.status === 401 || response.status === 403) return true;
  if (isRedirect(response.status)) return true;
  return isSuccess(response.status) && looksLikeLoginPage(response.text());
}

const LOGIN_PATH = /log-?in|sign-?in|auth/i;

/**
 * The anonymous response denies access in a recognisable way: 401, 403, or a redirect to the
 * login route (`loginPath`, or a path naming login or sign-in).
 */
export function deniesAnonymous(response: ProbeResponse, loginPath: string | null): boolean {
  if (response.status === 401 || response.status === 403) return true;
  if (!isRedirect(response.status) || response.location === null) return false;
  const target = URL.parse(response.location);
  if (target === null) return false;
  const path = target.pathname.replace(/\/+$/, '') || '/';
  const login = loginPath === null ? null : loginPath.replace(/\/+$/, '') || '/';
  return (login !== null && path === login) || LOGIN_PATH.test(path);
}

/** A served page with content (2xx, not a login form). */
export function servesContent(response: ProbeResponse): boolean {
  return isSuccess(response.status) && !looksLikeLoginPage(response.text());
}

const TITLE = /<title\b[^<>]{0,200}>([^<]{0,300})<\/title>/i;

/**
 * The shape of a response for "same kind of page" comparisons: sorted top-level JSON keys, or the
 * HTML title with digits generalised, or the content type alone.
 */
export function shapeOf(response: ProbeResponse): string {
  const type = (response.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const text = response.text();
  if (type.includes('json')) {
    try {
      const value: unknown = JSON.parse(text);
      if (Array.isArray(value)) return 'json:array';
      if (value !== null && typeof value === 'object') {
        return `json:{${Object.keys(value).sort().join(',')}}`;
      }
      return `json:${typeof value}`;
    } catch {
      return `type:${type}`;
    }
  }
  const title = TITLE.exec(inspectable(text))?.[1]?.replace(/\s+/g, ' ').trim();
  if (title !== undefined && title !== '') return `title:${title.replace(/\d+/g, '#')}`;
  return `type:${type}`;
}

/** Field names that name a record's owner. */
const OWNER_KEY =
  /^(?:owner|owner_?id|owner_?email|user|user_?id|username|user_?email|email|customer|customer_?id|customer_?email|account|account_?id|created_?by|author)$/i;
const OWNER_LABEL =
  /\b(owner|user(?:name)?|customer|account|e-?mail|created by|author)\s{0,10}[:=]\s{0,10}([^\s<>"',;]{1,120})/gi;
const OWNER_NESTED = /^(?:owner|user|customer|account|author|created_?by)$/i;

function ownerValue(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * The owner fields of one record, by normalised field name: top-level (or one level nested under
 * an owner-like key) JSON fields such as `owner`, `userId` or `email`, or labelled values such as
 * `Owner: alice@example.test` in a page. Other text (a contact address in a footer) is ignored.
 */
export function ownerFields(response: ProbeResponse): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  const type = (response.headers['content-type'] ?? '').toLowerCase();
  const text = response.text();
  if (type.includes('json')) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return fields;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return fields;
    for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
      const name = key.toLowerCase().replaceAll('_', '');
      if (OWNER_KEY.test(key)) {
        const found = ownerValue(field);
        if (found !== null) fields.set(name, found);
      }
      if (OWNER_NESTED.test(key) && field !== null && typeof field === 'object') {
        for (const [inner, nested] of Object.entries(field as Record<string, unknown>)) {
          if (!OWNER_KEY.test(inner)) continue;
          const found = ownerValue(nested);
          if (found !== null)
            fields.set(`${name}.${inner.toLowerCase().replaceAll('_', '')}`, found);
        }
      }
    }
    return fields;
  }
  const visible = inspectable(text).replace(/<[^<>]{0,2000}>/g, ' ');
  for (const match of visible.matchAll(OWNER_LABEL)) {
    const label = (match[1] ?? '').toLowerCase().replace(/[\s-]/g, '');
    const found = match[2];
    if (found !== undefined && !fields.has(label)) fields.set(label, found);
  }
  return fields;
}
